import schedule from 'node-schedule';
import { q } from './db.js';
import { makeEmptyFinishKb, winnerKeyboard } from '../utils/keyboards.js';
import { RICH, editLotKeyboard, editLotText } from '../utils/lotPost.js';
import { getContactNickname, CHANNEL_USERNAME } from "../config/env.js";
import { getAuctionLink, escapeHtml, formatUserLink, formatContactLink, truncateCaption, setStatusTag, userHref } from '../utils/utils.js';
import { t, getCurrency } from './i18n.js';
import { deliver } from './prefs.js';

/**
 * A one-button keyboard opening a user's profile, for users we only know by id.
 *
 * Their text mention is a tg://user?id= link, which only opens for readers whose
 * client already knows the user. A tg://user?id= inline button — the same kind
 * the channel winner banner uses — is resolved by Telegram and always opens.
 * Users with a known @username get a working t.me link in the text instead, so
 * they need no button.
 *
 * @param {number} userId - User whose profile to open.
 * @param {string} label - Button caption.
 * @returns {Object|undefined} Inline keyboard, or undefined when not needed.
 */
function profileButtonKb(userId, label) {
    if (!userId || !userHref(userId).startsWith('tg://')) return undefined;
    return { inline_keyboard: [[{ text: label, url: `tg://user?id=${userId}` }]] };
}

/**
 * Sends a notification with an optional profile button, resending it without
 * the button when the user's privacy settings forbid linking to them —
 * Telegram rejects the whole message in that case.
 *
 * @param {TelegramBot} bot - Telegram bot instance.
 * @param {number} chatId - Recipient.
 * @param {string} text - HTML text (used as the caption when a photo is given).
 * @param {Object} [replyMarkup] - Keyboard from profileButtonKb.
 * @param {string} [photoId] - Photo to send the text as a caption of.
 * @param {boolean} [silent] - Deliver without a notification sound.
 */
async function sendWithProfileButton(bot, chatId, text, replyMarkup, photoId, silent = false) {
    const send = (markup) => {
        const opts = {
            parse_mode: 'HTML',
            ...(markup ? { reply_markup: markup } : {}),
            ...(silent ? { disable_notification: true } : {})
        };
        return photoId
            ? bot.sendPhoto(chatId, photoId, { caption: truncateCaption(text), ...opts })
            : bot.sendMessage(chatId, text, opts);
    };
    try {
        return await send(replyMarkup);
    } catch (err) {
        if (replyMarkup && err.message?.includes('BUTTON_USER_PRIVACY_RESTRICTED')) return send();
        throw err;
    }
}

/**
 * Quiet "auction finished" notices waiting to go out, keyed by admin id.
 *
 * Lots from users are often submitted together with the same end time, and one
 * DM per closed lot buried every admin's chat. Notices about lots the admin
 * doesn't own are held briefly and sent as one digest; the owner's own
 * closings still go out immediately. The buffer lives in memory, so a restart
 * inside the window drops what was waiting.
 *
 * @type {Map<number, {items: Array<{single: string, line: string, button?: Object}>, timer: ?NodeJS.Timeout, firstAt: number}>}
 */
const adminDigests = new Map();

/** A digest goes out once no other lot has closed for this long... */
const DIGEST_QUIET_MS = 2 * 60_000;
/** ...but the first notice in it is never held longer than this. */
const DIGEST_MAX_WAIT_MS = 5 * 60_000;
/** Headroom under Telegram's 4096-character message limit. */
const DIGEST_MAX_LENGTH = 3800;

/**
 * Queues a quiet "auction finished" notice for an admin's next digest.
 *
 * @param {TelegramBot} bot - Telegram bot instance.
 * @param {number} adminId - Recipient.
 * @param {{single: string, line: string, button?: Object}} item - The full
 *   notice (sent as is when it ends up alone), its one-entry digest form, and
 *   an optional profile button for the winner.
 */
function queueAdminDigest(bot, adminId, item) {
    const now = Date.now();
    let digest = adminDigests.get(adminId);
    if (!digest) {
        digest = { items: [], timer: null, firstAt: now };
        adminDigests.set(adminId, digest);
    }
    digest.items.push(item);
    clearTimeout(digest.timer);
    const delay = Math.min(DIGEST_QUIET_MS, digest.firstAt + DIGEST_MAX_WAIT_MS - now);
    digest.timer = setTimeout(() => {
        flushAdminDigest(bot, adminId).catch(e =>
            console.error(`Failed to send finished-auctions digest to admin ${adminId}:`, e.message));
    }, Math.max(0, delay));
}

/**
 * Sends an admin's queued notices without sound: a single notice in its usual
 * form, several as one list, split across messages when it gets too long.
 *
 * @param {TelegramBot} bot - Telegram bot instance.
 * @param {number} adminId - Recipient.
 */
async function flushAdminDigest(bot, adminId) {
    const digest = adminDigests.get(adminId);
    adminDigests.delete(adminId);
    if (!digest || digest.items.length === 0) return;

    const { items } = digest;
    if (items.length === 1) {
        const [item] = items;
        const kb = item.button ? { inline_keyboard: [[item.button]] } : undefined;
        return sendWithProfileButton(bot, adminId, item.single, kb, undefined, true);
    }

    const header = t('scheduler.admin_finished_digest_header', { count: items.length });
    const chunks = [];
    let current = null;
    for (const item of items) {
        if (!current || current.text.length + item.line.length + 2 > DIGEST_MAX_LENGTH) {
            current = { text: header, buttons: [] };
            chunks.push(current);
        }
        current.text += '\n\n' + item.line;
        if (item.button) current.buttons.push([item.button]);
    }
    for (const chunk of chunks) {
        const kb = chunk.buttons.length ? { inline_keyboard: chunk.buttons } : undefined;
        await sendWithProfileButton(bot, adminId, chunk.text, kb, undefined, true);
    }
}

/**
 * Tells a user who submitted a lot how it ended. Admins who posted their own
 * lot already get the loud "sold" / "no bids" notice above, so only a seller
 * outside the admin list is messaged here; until now such a seller had to
 * watch the channel to find out their lot had closed.
 *
 * Never throws: a seller who blocked the bot must not stop the close.
 *
 * @param {TelegramBot} bot - Telegram bot instance.
 * @param {Object} row - The closed auction row.
 * @param {Array<{user_id: number}>} admins - Current admins.
 * @param {string} text - Rendered notification.
 * @param {Object} [replyMarkup] - Optional keyboard (e.g. a button to the winner).
 */
async function notifySeller(bot, row, admins, text, replyMarkup) {
    const sellerId = row.creator_id;
    if (!sellerId || admins.some(a => a.user_id === sellerId)) return;
    try {
        await sendWithProfileButton(bot, sellerId, text, replyMarkup, row.photo_id);
    } catch (e) {
        console.error(`Failed to notify seller ${sellerId}:`, e.message);
    }
}

/**
 * Sends the "you won" message, with a button to the seller when the auction's
 * contact is a user known only by id (see profileButtonKb).
 *
 * @param {TelegramBot} bot - Telegram bot instance.
 * @param {number} winnerId - Recipient.
 * @param {string} text - Rendered scheduler.winner_notify text.
 * @param {string} contact - The auction's contact: "@nick" or "tg://user?id=...".
 * @param {string} [photoId] - Auction photo to send the text as a caption of.
 */
export function sendWinnerNotification(bot, winnerId, text, contact, photoId) {
    const sellerId = Number(String(contact || '').match(/^tg:\/\/user\?id=(\d+)/)?.[1]);
    return sendWithProfileButton(bot, winnerId, text, profileButtonKb(sellerId, t('scheduler.kb.contact_seller')), photoId);
}

/**
 * Schedules the automatic closing of an auction and related reminders.
 * 
 * @param {TelegramBot} bot - Telegram bot instance.
 * @param {number} chat_id - The chat ID where the auction is posted.
 * @param {number} message_id - The message ID of the auction post.
 * @param {Date} when - The date and time when the auction should close.
 */
export function scheduleClose(bot, chat_id, message_id, when) {
    const id = `${chat_id}:${message_id}`;
    schedule.cancelJob(id);
    schedule.scheduleJob(id, when, async () => closeAuction(bot, chat_id, message_id));

    // Schedule 30m reminder
    scheduleReminder(bot, chat_id, message_id, when);

    // Schedule custom notifications
    scheduleCustomNotifications(bot, chat_id, message_id, when);
}

/**
 * Cancels every scheduled job belonging to an auction (close, reminder and
 * per-user custom notifications). Must be called when an auction is deleted,
 * otherwise the jobs stay in node-schedule's registry and fire against a
 * missing row.
 *
 * @param {number} chat_id - The chat ID.
 * @param {number} message_id - The message ID.
 */
export function cancelAuctionJobs(chat_id, message_id) {
    schedule.cancelJob(`${chat_id}:${message_id}`);
    schedule.cancelJob(`reminder:${chat_id}:${message_id}`);
    const notifyPrefix = `notify:${chat_id}:${message_id}:`;
    for (const name of Object.keys(schedule.scheduledJobs)) {
        if (name.startsWith(notifyPrefix)) schedule.cancelJob(name);
    }
}

/**
 * Schedules custom notifications set by users for an auction.
 * 
 * @param {TelegramBot} bot - Telegram bot instance.
 * @param {number} chat_id - The chat ID.
 * @param {number} message_id - The message ID.
 * @param {Date} endAt - The end date.
 */
export function scheduleCustomNotifications(bot, chat_id, message_id, endAt) {
    const notifications = q.getAuctionNotifications.all(chat_id, message_id);
    for (const n of notifications) {
        // An extension longer than the reminder's lead time pushes its fire
        // time back into the future — don't send "N hours left" a second time.
        if (sentNotifications.has(notifyKey(chat_id, message_id, n.user_id, n.hours))) continue;
        scheduleOneCustomNotification(bot, chat_id, message_id, n.user_id, n.hours, endAt);
    }
}

/**
 * Custom notifications already delivered in this process, so rescheduling on
 * an extension doesn't send them again. A reminder the user sets anew (even
 * with the same hours) clears its entry.
 *
 * @type {Set<string>}
 */
const sentNotifications = new Set();

const notifyKey = (chat_id, message_id, userId, hours) => `${chat_id}:${message_id}:${userId}:${hours}`;

/**
 * Schedules a single custom notification.
 * 
 * @param {TelegramBot} bot - Telegram bot instance.
 * @param {number} chat_id - Chat ID.
 * @param {number} message_id - Message ID.
 * @param {number} userId - User ID.
 * @param {number} hours - Hours before end.
 * @param {Date} endAt - End date.
 */
export function scheduleOneCustomNotification(bot, chat_id, message_id, userId, hours, endAt) {
    const id = `notify:${chat_id}:${message_id}:${userId}`;
    schedule.cancelJob(id);
    sentNotifications.delete(notifyKey(chat_id, message_id, userId, hours));

    return _scheduleOneCustomNotification(bot, chat_id, message_id, userId, hours, endAt, id);
}

/**
 * Cancels a single user's custom notification job (e.g. when the user removes
 * their reminder). Without this the node-schedule job lingers in the registry
 * until its fire time even though the DB row is gone.
 *
 * @param {number} chat_id - Chat ID.
 * @param {number} message_id - Message ID.
 * @param {number} userId - User ID.
 */
export function cancelCustomNotification(chat_id, message_id, userId) {
    schedule.cancelJob(`notify:${chat_id}:${message_id}:${userId}`);
}

function _scheduleOneCustomNotification(bot, chat_id, message_id, userId, hours, endAt, id) {

    const notifyTime = new Date(endAt.getTime() - hours * 60 * 60 * 1000);
    if (notifyTime > new Date()) {
        schedule.scheduleJob(id, notifyTime, async () => {
            const row = q.getAuction.get(chat_id, message_id);
            if (!row || row.status !== 'active') return;

            // Check if this notification still exists in DB (not removed by user)
            const exists = q.getNotification.get(chat_id, message_id, userId);
            if (!exists || exists.hours !== hours) return;

            const link = getAuctionLink(chat_id, message_id);
            const cur = getCurrency();
            const text = t('admin.notify_reminder', {
                link,
                title: row.title,
                hours,
                price: row.current_price,
                cur
            });

            sentNotifications.add(notifyKey(chat_id, message_id, userId, hours));
            try {
                await bot.sendMessage(userId, text, { parse_mode: 'HTML' });
            } catch (err) {
                console.error(`Failed to send custom notify to ${userId}:`, err.message);
            }
        });
    }
}

/**
 * Schedules a reminder 30 minutes before the auction ends.
 * 
 * @param {TelegramBot} bot - Telegram bot instance.
 * @param {number} chat_id - The chat ID where the auction is posted.
 * @param {number} message_id - The message ID of the auction post.
 * @param {Date} endAt - The date and time when the auction ends.
 */
export function scheduleReminder(bot, chat_id, message_id, endAt) {
    const reminderId = `reminder:${chat_id}:${message_id}`;
    schedule.cancelJob(reminderId);

    const reminderTime = new Date(endAt.getTime() - 30 * 60 * 1000);
    if (reminderTime > new Date()) {
        schedule.scheduleJob(reminderId, reminderTime, async () => sendReminder(bot, chat_id, message_id));
    }
}

/**
 * Sends a reminder to all bidders of an auction.
 * 
 * @param {TelegramBot} bot - Telegram bot instance.
 * @param {number} chat_id - The chat ID where the auction is posted.
 * @param {number} message_id - The message ID of the auction post.
 */
export async function sendReminder(bot, chat_id, message_id) {
    const row = q.getAuction.get(chat_id, message_id);
    if (!row || row.status !== 'active') return;

    const bidders = q.getBidders.all(chat_id, message_id);
    if (bidders.length === 0) return;

    const auctionLink = getAuctionLink(chat_id, message_id);
    const reminderText = t('scheduler.reminder_30m', {
        link: auctionLink,
        title: row.title,
        price: row.current_price
    });

    // Send in bounded-concurrency chunks instead of one-by-one: parallel within
    // a chunk for speed, chunked to stay under Telegram's ~30 msg/s limit.
    const CHUNK = 25;
    for (let i = 0; i < bidders.length; i += CHUNK) {
        await Promise.allSettled(bidders.slice(i, i + CHUNK).map(bidder =>
            deliver(bot, bidder.user_id, 'reminder', { text: reminderText })
                .catch(err => console.error(`Failed to send reminder to ${bidder.user_id}:`, err.message))
        ));
        if (i + CHUNK < bidders.length) {
            await new Promise(r => setTimeout(r, 1000));
        }
    }
}

/**
 * Rate-limit retries in flight, keyed by `chat_id:message_id`.
 *
 * A single close edits the post twice (status tag, then keyboard). Without this
 * map each failed edit queued its own retry, so one rate-limited close became
 * two, then four — a storm that kept the bot rate-limited indefinitely. One
 * retry per auction at a time, and a cap so it eventually gives up.
 *
 * @type {Map<string, {timer: ?NodeJS.Timeout, attempts: number}>}
 */
const closeRetries = new Map();

/**
 * Auctions whose closed keyboard Telegram has accepted in this process.
 *
 * Every bid on a finished lot calls closeAuction again; without this each of
 * those spent a channel edit only to get "message is not modified" back. After
 * a restart the set is empty, so the first close redoes the edit once.
 *
 * @type {Set<string>}
 */
const closedKeyboards = new Set();

/** How many times a rate-limited close is retried before it is abandoned. */
const MAX_CLOSE_RETRIES = 10;

function isRateLimit(err) {
    return err.message.includes('Too Many Requests') || err.response?.status === 429;
}

/**
 * Seconds Telegram asked us to wait, or null when it didn't say.
 */
function parseRetryAfter(err) {
    const fromBody = err.response?.body?.parameters?.retry_after;
    if (Number.isFinite(fromBody)) return fromBody;
    const match = /retry after (\d+)/i.exec(err.message || '');
    return match ? Number(match[1]) : null;
}

/**
 * Queues one retry of a rate-limited close, honouring Telegram's retry_after.
 *
 * A retry already in flight wins: further failures from the same close (or from
 * a concurrent one on the same auction) are dropped rather than stacked.
 *
 * @param {TelegramBot} bot - Telegram bot instance.
 * @param {number} chat_id - The chat ID where the auction is posted.
 * @param {number} message_id - The message ID of the auction post.
 * @param {Error} err - The 429 that triggered the retry.
 */
function scheduleCloseRetry(bot, chat_id, message_id, err) {
    const key = `${chat_id}:${message_id}`;
    const entry = closeRetries.get(key) || { timer: null, attempts: 0 };
    if (entry.timer) return;

    if (entry.attempts >= MAX_CLOSE_RETRIES) {
        console.error(`Giving up closing auction ${key} after ${entry.attempts} rate-limited attempts. The post may still show the active hashtag or the old keyboard.`);
        return;
    }

    entry.attempts++;
    // Telegram's retry_after is authoritative; back off on our own only when it
    // didn't tell us how long to wait.
    const retryAfter = parseRetryAfter(err);
    const seconds = retryAfter !== null
        ? retryAfter + 1 + Math.floor(Math.random() * 5)
        : Math.min(30 * entry.attempts, 600) + Math.floor(Math.random() * 30);

    console.warn(`Too Many Requests while closing auction ${key}. Retry ${entry.attempts}/${MAX_CLOSE_RETRIES} in ${seconds}s`);
    entry.timer = setTimeout(() => {
        entry.timer = null;
        closeAuction(bot, chat_id, message_id).catch(e =>
            console.error(`Retry of closeAuction ${key} failed:`, e.message));
    }, seconds * 1000);
    closeRetries.set(key, entry);
}

/**
 * Closes an auction, updates the UI, and notifies the winner and admins.
 *
 * @param {TelegramBot} bot - Telegram bot instance.
 * @param {number} chat_id - The chat ID where the auction is posted.
 * @param {number} message_id - The message ID of the auction post.
 * @param {boolean} [force=false] - Close even if end_at is still in the future (manual admin close).
 */
export async function closeAuction(bot, chat_id, message_id, force = false) {
    const row = q.getAuction.get(chat_id, message_id);
    if (!row) return;

    // Guard against stale close jobs: if the auction was extended (continuous mode)
    // after this job was scheduled, don't close early — reschedule to the real end time.
    if (!force && row.status === 'active') {
        const endAt = new Date(row.end_at);
        if (endAt > new Date()) {
            console.warn(`Stale close job for auction ${chat_id}:${message_id} — end_at is ${row.end_at}, rescheduling.`);
            scheduleClose(bot, chat_id, message_id, endAt);
            return;
        }
    }

    if (row.status !== 'finished') {
        q.finish.run(chat_id, message_id);
        // A post that was active again since its last close needs its closed
        // keyboard put back.
        closedKeyboards.delete(`${chat_id}:${message_id}`);
    }

    const freshRow = q.getAuction.get(chat_id, message_id);
    if (!freshRow) return;

    const retryKey = `${chat_id}:${message_id}`;
    let rateLimited = false;
    // Set once a DM has gone out, so a failure after that point doesn't hand
    // the claim back and have the retry message the same people again.
    let notifySent = false;
    // Claim the DMs on their own flag rather than gating them on the status.
    // The row is marked finished above, before any post edit runs, so a close
    // that dies on a rate-limited edit used to come back as "already finished"
    // and skip the winner/admin notifications for good. The claim is atomic so
    // two concurrent closes of the same auction still send them only once.
    const shouldNotify = q.claimCloseNotify.run(chat_id, message_id).changes === 1;
    // A rate limit on the channel post is not a reason to withhold the DMs —
    // they go to different chats and are not what Telegram throttled. Only the
    // remaining post edit is left to the queued retry.
    let skipPostEdits = false;
    const skipKeyboardEdit = () => skipPostEdits || closedKeyboards.has(retryKey);
    const keyboardDone = () => closedKeyboards.add(retryKey);

    const rescheduleIfLimit = async (err) => {
        if (!isRateLimit(err)) return false;
        rateLimited = true;
        scheduleCloseRetry(bot, chat_id, message_id, err);
        return true;
    };

    const auctionLink = getAuctionLink(chat_id, message_id);
    const admins = q.getAllAdmins.all();

    // Flip the status hashtag in the post header (#активний → #завершений, in the
    // bot's language). setStatusTag rewrites the header tag instead of patching
    // occurrences, so a post that picked up a stray tag from an older restart is
    // cleaned up here — the winner/empty keyboard is re-applied by the branches below.
    //
    // Deliberately NOT gated on a first-close check: the row is marked finished before
    // this edit runs, so a single failed edit (rate limit, network blip, restart
    // between the two) would otherwise never be retried and the post would keep
    // #активний forever. full_text is only written back once Telegram accepts the
    // edit, so a post still carrying #активний still differs here and is retried,
    // while one already flipped compares equal and costs no API call.
    if (freshRow.full_text) {
        const updatedText = setStatusTag(freshRow.full_text, 'finished');
        if (updatedText && updatedText !== freshRow.full_text) {
            const editCaption = () => bot.editMessageCaption(truncateCaption(updatedText), {
                chat_id, message_id, parse_mode: 'HTML'
            });
            const editText = () => bot.editMessageText(updatedText, {
                chat_id, message_id, parse_mode: 'HTML'
            });
            try {
                try {
                    if (freshRow.post_kind === RICH) {
                        // A rich post is rewritten whole anyway, so the final
                        // buttons go in the same edit instead of a second one.
                        const finalKb = (withLink) => freshRow.leader_id
                            ? winnerKeyboard(freshRow.leader_id, freshRow.leader_name, freshRow.current_price, withLink)
                            : makeEmptyFinishKb();
                        await editLotText(bot, freshRow, updatedText, finalKb(true)).catch(err => {
                            if (!err.message.includes('BUTTON_USER_PRIVACY_RESTRICTED')) throw err;
                            return editLotText(bot, freshRow, updatedText, finalKb(false));
                        });
                        keyboardDone();
                    } else {
                        await (freshRow.photo_id ? editCaption() : editText());
                    }
                } catch (err) {
                    // photo_id can disagree with the actual message (post re-sent or
                    // edited by hand) — try the other edit method before giving up.
                    if (err.message.includes('there is no text in the message to edit')) {
                        await editCaption();
                    } else if (err.message.includes('there is no caption in the message to edit')) {
                        await editText();
                    } else {
                        throw err;
                    }
                }
                q.updateAuctionFullText.run(updatedText, chat_id, message_id);
                freshRow.full_text = updatedText;
            } catch (err) {
                // Skip the keyboard edit on a rate limit instead of attempting
                // it: that call would only collect its own 429 and the queued
                // retry redoes both edits anyway. The notifications below still
                // run — they are DMs, not edits to the throttled channel post.
                if (await rescheduleIfLimit(err)) skipPostEdits = true;
                else if (!err.message.includes('message is not modified')) {
                    console.error(`Failed to update status tag for auction ${chat_id}:${message_id}:`, err.message);
                }
            }
        }
    }

    if (freshRow.leader_id) {
        try {
            if (!skipKeyboardEdit()) await editLotKeyboard(bot, chat_id, message_id,
                winnerKeyboard(freshRow.leader_id, freshRow.leader_name, freshRow.current_price)
            ).then(keyboardDone).catch(async (err) => {
                if (await rescheduleIfLimit(err)) return;
                if (err.message.includes('BUTTON_USER_PRIVACY_RESTRICTED')) {
                    // Privacy settings prevent profile link, retry without it
                    await editLotKeyboard(bot, chat_id, message_id,
                        winnerKeyboard(freshRow.leader_id, freshRow.leader_name, freshRow.current_price, false)
                    ).then(keyboardDone).catch(async (e) => {
                        if (await rescheduleIfLimit(e)) return;
                        if (e.message.includes('message is not modified')) keyboardDone();
                        else console.error(`Failed to update winner keyboard (no-link) for auction ${chat_id}:${message_id}:`, e.message);
                    });
                } else if (err.message.includes('message is not modified')) {
                    keyboardDone();
                } else {
                    console.error(`Failed to update winner keyboard for auction ${chat_id}:${message_id}:`, err.message);
                }
            });

            if (shouldNotify) {
                // Notify winner
                const nickname = freshRow.admin_contact || getContactNickname();
                const adminLink = formatContactLink(nickname);
                
                const winnerText = t('scheduler.winner_notify', {
                    link: auctionLink,
                    title: freshRow.title,
                    price: freshRow.current_price,
                    admin_link: adminLink
                });
                notifySent = true;
                try {
                    await sendWinnerNotification(bot, freshRow.leader_id, winnerText, nickname, freshRow.photo_id);
                } catch (err) {
                    console.error(`Failed to notify winner ${freshRow.leader_id}:`, err.message);
                }

                // Notify admins. The admin who created the auction gets the loud
                // "sold" banner right away so their own sale stands out; everyone
                // else gets the quiet variant through the digest, so lots closing
                // together arrive as one silent message. creator_id is null for
                // auctions picked up from a raw channel post, and is the
                // submitting user's id for approved user auctions — in both cases
                // no admin owns it and all of them get the digest.
                const escapedWinnerName = escapeHtml(freshRow.leader_name);
                const notifyVars = {
                    link: auctionLink,
                    title: freshRow.title,
                    price: freshRow.current_price,
                    user_id: freshRow.leader_id,
                    name: escapedWinnerName,
                    mention: formatUserLink(freshRow.leader_id, freshRow.leader_name)
                };
                const ownerNotifyText = t('scheduler.admin_finished_notify', notifyVars);
                const otherNotifyText = t('scheduler.admin_finished_notify_other', notifyVars);
                const winnerKb = profileButtonKb(freshRow.leader_id, t('scheduler.kb.open_winner'));
                const digestItem = {
                    single: otherNotifyText,
                    line: t('scheduler.admin_digest_sold', notifyVars),
                    // Several winners can share a digest, so its button names whose profile it opens.
                    button: profileButtonKb(freshRow.leader_id,
                        t('scheduler.kb.open_winner_named', { name: String(freshRow.leader_name || freshRow.leader_id).slice(0, 40) })
                    )?.inline_keyboard[0][0]
                };
                await Promise.allSettled(admins.map(admin => {
                    if (freshRow.creator_id !== admin.user_id) {
                        queueAdminDigest(bot, admin.user_id, digestItem);
                        return;
                    }
                    return sendWithProfileButton(bot, admin.user_id, ownerNotifyText, winnerKb)
                        .catch(e => console.error(`Failed to notify admin ${admin.user_id}:`, e.message));
                }));

                await notifySeller(bot, freshRow, admins, t('scheduler.seller_sold_notify', notifyVars),
                    profileButtonKb(freshRow.leader_id, t('scheduler.kb.contact_winner')));
            }
        } catch (e) {
            console.error('Error closing auction with winner:', e.message);
            // Hand the claim back so the queued retry can still send the DMs.
            if (shouldNotify && !notifySent) q.releaseCloseNotify.run(chat_id, message_id);
        }
    } else {
        try {
            if (!skipKeyboardEdit()) await editLotKeyboard(bot, chat_id, message_id,
                makeEmptyFinishKb()
            ).then(keyboardDone).catch(async (err) => {
                if (await rescheduleIfLimit(err)) return;
                if (err.message.includes('message is not modified')) {
                    keyboardDone();
                } else {
                    console.error(`Failed to update empty finish keyboard for auction ${chat_id}:${message_id}:`, err.message);
                }
            });

            if (shouldNotify) {
                // Notify admins about no bids; only the creator hears it, the
                // rest get it in their quiet digest.
                const noBidsVars = { link: auctionLink, title: freshRow.title };
                const adminNotifyText = t('scheduler.admin_no_bids_notify', noBidsVars);
                const digestItem = { single: adminNotifyText, line: t('scheduler.admin_digest_no_bids', noBidsVars) };
                notifySent = true;
                await Promise.allSettled(admins.map(admin => {
                    if (freshRow.creator_id !== admin.user_id) {
                        queueAdminDigest(bot, admin.user_id, digestItem);
                        return;
                    }
                    return bot.sendMessage(admin.user_id, adminNotifyText, { parse_mode: 'HTML' })
                        .catch(e => console.error(`Failed to notify admin ${admin.user_id}:`, e.message));
                }));

                await notifySeller(bot, freshRow, admins, t('scheduler.seller_no_bids_notify', noBidsVars));
            }
        } catch (e) {
            console.error('Error closing auction without winner:', e.message);
            if (shouldNotify && !notifySent) q.releaseCloseNotify.run(chat_id, message_id);
        }
    }

    // Got through without a 429: drop the attempt counter so a later close of
    // this auction (after a restart) starts from a clean budget.
    if (!rateLimited) closeRetries.delete(retryKey);
}

/**
 * Puts the winner banner back on a finished lot's post after its winner
 * changed (a second-chance offer was accepted), dropping the profile link when
 * the new winner's privacy settings forbid it.
 *
 * @param {TelegramBot} bot - Telegram bot instance.
 * @param {Object} row - The auction row, with the new winner.
 */
export async function refreshWinnerKeyboard(bot, row) {
    const edit = (withLink) => editLotKeyboard(bot, row.chat_id, row.message_id,
        winnerKeyboard(row.leader_id, row.leader_name, row.current_price, withLink));
    try {
        await edit(true).catch(err => {
            if (err.message.includes('BUTTON_USER_PRIVACY_RESTRICTED')) return edit(false);
            throw err;
        });
    } catch (err) {
        if (!err.message.includes('message is not modified')) {
            console.error(`Failed to update winner keyboard for auction ${row.chat_id}:${row.message_id}:`, err.message);
        }
    }
}

/**
 * Restores all scheduled closing jobs for active auctions after a bot restart.
 * 
 * @param {TelegramBot} bot - Telegram bot instance.
 */
export function restoreJobs(bot) {
    const rows = q.selectActive.all();
    // Stagger overdue closes: each one edits the channel message and notifies
    // winner + all admins, so firing them all at once on restart would burst
    // straight into Telegram's rate limit. Space them ~3s apart.
    let overdueIndex = 0;
    for (const r of rows) {
        const when = new Date(r.end_at);
        if (when > new Date()) {
            scheduleClose(bot, r.chat_id, r.message_id, when);
        } else {
            setTimeout(() => closeAuction(bot, r.chat_id, r.message_id), 2_000 + overdueIndex * 3_000);
            overdueIndex++;
        }
    }

    // Restore custom notifications
    const notifications = q.getAllActiveNotifications.all();
    for (const n of notifications) {
        const endAt = new Date(n.end_at);
        scheduleOneCustomNotification(bot, n.chat_id, n.message_id, n.user_id, n.hours, endAt);
    }
}

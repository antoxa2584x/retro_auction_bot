import { q, undoLastBidTransaction } from '../../services/db.js';
import { 
    makeKb, 
    makeAdminActiveKb, 
    makeAdminFinishedKb, 
    makeAdminAuctionActionKb, 
    makeAdminPanelKb, 
    winnerKeyboard, 
    makeEmptyFinishKb,
    makeAdminPendingKb,
    makeAdminPendingViewKb,
    makeAdminPendingRejectKb,
    makeAdminRestartQueueKb,
    makeAdminRestartRequestKb,
    REJECT_REASONS
} from '../../utils/keyboards.js';
import { getChannelId, TZ, getContactNickname } from "../../config/env.js";
import { logError, logWarn } from '../../services/logger.js';
import { verifyAuctionStored, logAuctionNotFound } from '../../services/diagnostics.js';
import { formatInTimeZone } from 'date-fns-tz';
import { scheduleClose, closeAuction, cancelAuctionJobs, sendWinnerNotification } from '../../services/scheduler.js';
import { 
    getAuctionLink, 
    formatUserLink, 
    formatUserLinkById,
    userHref,
    formatContactLink, 
    buildAuctionText,
    sendAuctionGallery,
    safeEditMessage,
    stripHtml,
    truncateCaption,
    setStatusTag,
    escapeHtml,
    pendingEndAt
} from '../../utils/utils.js';
import { t, getCurrency } from '../../services/i18n.js';
import { attachAuctionKeyboard, restoreAuctionKeyboards, isKeyboardSweepRunning } from '../../utils/publish.js';
import { isBanned, isAdminUser } from '../../services/bans.js';
import { formatRatingSummary, formatRecentComments } from '../../services/ratings.js';
import { notifyNewAuction } from '../../services/alerts.js';
import { reconstructAuctionText } from '../../utils/parse.js';

function isAdmin(userId) {
    const admin = q.getAdmin.get(userId);
    return admin && admin.otp_code === null;
}

/** @type {Map<number, {pending_id?: string, card_msg_id?: number, gallery_msg_ids?: number[]}>} */
const adminSessions = new Map();

/**
 * Whether the admin pressed "Reject" and the bot is waiting for a typed reason.
 *
 * @param {number} userId
 * @returns {boolean}
 */
export function isAwaitingRejectReason(userId) {
    return Boolean(adminSessions.get(userId)?.pending_id);
}

/**
 * Removes the review card of a pending auction and its photo gallery.
 *
 * The card carries the approve/reject buttons, and the panel that follows a
 * decision is a new message — so without this the settled lot would leave a
 * card with live buttons sitting above it.
 *
 * @param {TelegramBot} bot
 * @param {number} chatId
 * @param {number} userId
 * @param {{keepMsgId?: number|null}} [opts] - Card to leave alone because the
 *   caller edits it in place instead.
 */
async function cleanupReview(bot, chatId, userId, { keepMsgId = null } = {}) {
    const session = adminSessions.get(userId);
    if (!session) return;

    if (session.gallery_msg_ids) {
        for (const msgId of session.gallery_msg_ids) {
            await bot.deleteMessage(chatId, msgId).catch(() => {});
        }
        session.gallery_msg_ids = [];
    }

    if (session.card_msg_id && session.card_msg_id !== keepMsgId) {
        await bot.deleteMessage(chatId, session.card_msg_id).catch(() => {});
    }
    session.card_msg_id = null;
}

/**
 * Renders the admin card for a single auction: details plus the action keyboard.
 *
 * Shared by the "view auction" callback and by the actions that change the
 * auction in place — they re-render this card instead of bouncing the admin
 * back to the panel.
 *
 * @param {TelegramBot} bot
 * @param {number} chatId - Admin chat holding the card.
 * @param {number} messageId - Message to edit in place.
 * @param {number} targetChatId - Auction's chat ID.
 * @param {number} targetMsgId - Auction's message ID.
 * @returns {Promise<boolean>} false when the auction row no longer exists.
 */
export async function sendAdminAuctionView(bot, chatId, messageId, targetChatId, targetMsgId) {
    const a = q.getAuction.get(targetChatId, targetMsgId);
    if (!a) return false;

    const endDate = formatInTimeZone(new Date(a.end_at), TZ, 'dd.MM.yyyy HH:mm');
    const link = getAuctionLink(targetChatId, targetMsgId);

    const statusText = a.status === 'active' ? t('admin.status_active') : t('admin.status_finished');

    const winner = a.leader_id
        ? formatUserLink(a.leader_id, a.leader_name)
        : t('bid.no_bids');

    const contactLink = formatContactLink(a.admin_contact);

    const currentBidText = q.getSetting.get('AUCTION_CURRENT_BID_TEXT')?.value || t('bid.current_bid_label');
    const priceLabel = a.leader_id ? currentBidText : t('admin.auction_min_bid_text').replace(/^(🔸|💰)\s*/, '');

    // Ratings of the people on the lot: whoever is leading or won, and a seller
    // who isn't an admin.
    const ratingLines = [];
    if (a.leader_id) ratingLines.push(t('rating.admin_leader_line', { summary: formatRatingSummary(a.leader_id) }));
    if (a.creator_id && !isAdminUser(a.creator_id)) {
        ratingLines.push(t('rating.admin_seller_line', { summary: formatRatingSummary(a.creator_id) }));
    }

    const text = t('admin.panel_header') + '\n\n' +
        (ratingLines.length ? ratingLines.join('\n') + '\n\n' : '') +
        t('admin.auction_details', {
            title: a.title,
            chat_id: targetChatId,
            message_id: targetMsgId,
            price: `${a.current_price} (${priceLabel})`,
            status: statusText,
            end_at: endDate,
            winner: winner,
            contact_link: contactLink,
            link: link
        });

    const kb = makeAdminAuctionActionKb(targetChatId, targetMsgId, a.status, a);
    try {
        await safeEditMessage(bot, chatId, messageId, text, {
            parse_mode: 'HTML',
            reply_markup: kb
        });
    } catch (e) {
        await bot.deleteMessage(chatId, messageId).catch(() => {});
        await bot.sendMessage(chatId, text, {
            parse_mode: 'HTML',
            reply_markup: kb
        });
    }
    return true;
}

/**
 * Shows a text-only admin list screen in place of the panel message, replacing
 * the message instead when it is a photo card or can't be edited.
 *
 * @param {TelegramBot} bot - Telegram bot instance.
 * @param {Object} message - The message the callback came from.
 * @param {string} text - Screen text.
 * @param {Object} replyMarkup - Inline keyboard.
 */
export async function showAdminList(bot, message, text, replyMarkup) {
    const chatId = message.chat.id;
    const opts = { parse_mode: 'HTML', reply_markup: replyMarkup, link_preview_options: { is_disabled: true } };
    if (!message.photo) {
        try {
            return await safeEditMessage(bot, chatId, message.message_id, text, opts);
        } catch (e) {}
    }
    await bot.deleteMessage(chatId, message.message_id).catch(() => {});
    return await bot.sendMessage(chatId, text, opts);
}

/**
 * Sends the pending-auctions queue as a fresh panel message — where the admin
 * goes back to after settling a lot, so the next one is a tap away. The lot's
 * card is already gone by then (cleanupReview), so there is nothing to edit.
 *
 * @param {TelegramBot} bot - Telegram bot instance.
 * @param {number} chatId - Admin's chat.
 */
async function sendPendingQueue(bot, chatId) {
    const pending = q.getPendingAuctions.all();
    const text = pending.length > 0 ? t('admin.pending_auctions_header') : t('admin.no_pending_auctions');
    return bot.sendMessage(chatId, text, {
        parse_mode: 'HTML',
        reply_markup: makeAdminPendingKb(pending, q.getRestartRequests.all().length),
        link_preview_options: { is_disabled: true }
    });
}

/**
 * Whether a restart request was opened from the panel's restart queue (its
 * card has a back button to it) rather than from the DM sent to every admin.
 *
 * @param {Object} message - The message the callback came from.
 * @returns {boolean}
 */
function isFromRestartQueue(message) {
    return !!message.reply_markup?.inline_keyboard?.some(row =>
        row.some(b => b.callback_data === 'adm_restart_queue'));
}

/**
 * Shows the restart queue in place of the panel message, optionally with a
 * line on what just happened above it.
 *
 * @param {TelegramBot} bot - Telegram bot instance.
 * @param {Object} message - The message the callback came from.
 * @param {string} [notice] - HTML shown above the queue.
 */
async function showRestartQueue(bot, message, notice) {
    const requests = q.getRestartRequests.all();
    const text = requests.length > 0 ? t('admin.restart_queue_header') : t('admin.no_restart_requests');
    return showAdminList(bot, message, notice ? `${notice}\n\n${text}` : text, makeAdminRestartQueueKb(requests));
}

/**
 * Reports the outcome of a restart request: back in the restart queue when it
 * was handled from the panel, otherwise by replacing the admin's DM.
 *
 * @param {TelegramBot} bot - Telegram bot instance.
 * @param {Object} message - The message the callback came from.
 * @param {string} text - HTML outcome text.
 */
async function reportRestartOutcome(bot, message, text) {
    if (isFromRestartQueue(message)) {
        return showRestartQueue(bot, message, text).catch(e => console.error('Failed to show restart queue:', e.message));
    }
    return bot.editMessageText(text, {
        chat_id: message.chat.id,
        message_id: message.message_id,
        parse_mode: 'HTML'
    }).catch(() => {});
}

/**
 * Registers handlers for managing auctions in the admin panel.
 * 
 * @param {TelegramBot} bot - Telegram bot instance.
 */
export function registerManageHandlers(bot) {
    bot.on('callback_query', async (query) => {
        const { data, message, from } = query;
        const chatId = message.chat.id;
        const messageId = message.message_id;

        if (data.startsWith('adm_res_approve:')) {
            if (!isAdmin(from.id)) return bot.answerCallbackQuery(query.id, { text: t('admin.insufficient_permissions'), show_alert: true }).catch(() => {});
            
            const parts = data.split(':');
            const targetUserId = Number(parts[1]);
            const targetChatId = Number(parts[2]);
            const targetMsgId = Number(parts[3]);

            const a = q.getAuction.get(targetChatId, targetMsgId);
            if (!a) return bot.answerCallbackQuery(query.id, { text: t('bid.not_found'), show_alert: true });

            if (isBanned(targetUserId)) {
                return bot.answerCallbackQuery(query.id, { text: t('ban.author_banned_alert'), show_alert: true }).catch(() => {});
            }

            // Atomically claim this restart request. If another admin already
            // approved or rejected it, the claim fails and we bail out so the
            // auction isn't posted to the channel twice.
            if (q.claimRestart.run(targetChatId, targetMsgId).changes === 0) {
                await bot.answerCallbackQuery(query.id, { text: t('admin.restart_already_handled'), show_alert: true }).catch(() => {});
                await reportRestartOutcome(bot, message, t('admin.restart_already_handled'));
                return;
            }

            // Settling the request doesn't stop an admin from restarting the same
            // auction from the panel at that very moment — take the posting lock too,
            // and hand the request back if someone else is already posting it.
            if (q.lockRestart.run(targetChatId, targetMsgId).changes === 0) {
                q.releaseRestart.run(targetChatId, targetMsgId);
                await bot.answerCallbackQuery(query.id, { text: t('admin.restart_in_progress'), show_alert: true }).catch(() => {});
                return;
            }

            await bot.answerCallbackQuery(query.id).catch(() => {});

            let restartOk = false;
            try {
                // Inside the try so that a throw in the date/text building — an
                // unparsable end_at, say — still releases the claim and the lock.
                let minBid = a.min_bid;
                let step = a.step;
                let durationDays = 4;
                let endHour = new Date(a.end_at).getHours();

                if (parts.length >= 8) {
                    minBid = Number(parts[4]);
                    step = Number(parts[5]);
                    durationDays = Number(parts[6]);
                    endHour = Number(parts[7]);
                }

                const newEnd = new Date();
                newEnd.setDate(newEnd.getDate() + durationDays);
                newEnd.setHours(endHour, 0, 0, 0);

                const updatedFullText = reconstructAuctionText(a.full_text, {
                    min_bid: minBid,
                    step: step,
                    end_at: newEnd.toISOString(),
                    is_continuous: a.is_continuous,
                    continuous_minutes: a.continuous_minutes
                });

                // All photos of the auction (main + additional). Fall back to the
                // single main photo_id for auctions posted before photo_ids was tracked.
                const photoIds = a.photo_ids ? a.photo_ids.split(',') : (a.photo_id ? [a.photo_id] : []);

                // Posted without a keyboard: the buttons encode the message_id
                // Telegram only assigns on send, so they're attached below.
                let newMsg;
                if (a.photo_id) {
                    newMsg = await bot.sendPhoto(targetChatId, a.photo_id, {
                        caption: truncateCaption(updatedFullText),
                        parse_mode: 'HTML'
                    });
                } else {
                    newMsg = await bot.sendMessage(targetChatId, updatedFullText, {
                        parse_mode: 'HTML'
                    });
                }

                // Insert synchronously right after the send (before any further
                // await) so the row with the real message_id exists before the
                // channel_post update for this message can race in.
                q.insertAuction.run({
                    chat_id: targetChatId,
                    message_id: newMsg.message_id,
                    title: a.title,
                    full_text: updatedFullText,
                    photo_id: a.photo_id,
                    photo_ids: a.photo_ids || null,
                    min_bid: minBid,
                    step: step,
                    current_price: minBid,
                    admin_contact: a.admin_contact,
                    end_at: newEnd.toISOString(),
                    is_continuous: a.is_continuous,
                    continuous_minutes: a.continuous_minutes,
                    creator_id: a.creator_id,
                    category: a.category || null
                });

                verifyAuctionStored('restart_request_approval', targetChatId, newMsg.message_id, {
                    creator_id: a.creator_id,
                    approved_by: from.id,
                    replaced_message_id: targetMsgId
                });

                // Now that the message_id exists, give the post its buttons.
                await attachAuctionKeyboard(bot, {
                    source: 'restart_request_approval',
                    chatId: targetChatId,
                    messageId: newMsg.message_id,
                    price: minBid,
                    extra: { replaced_message_id: targetMsgId }
                });

                // Repost the additional photos as a gallery under the new post and
                // remember their message_ids so a future restart can clean them up.
                if (photoIds.length > 1) {
                    try {
                        const galleryMsgs = await sendAuctionGallery(bot, targetChatId, photoIds, newMsg.message_id);
                        if (Array.isArray(galleryMsgs) && galleryMsgs.length > 0) {
                            q.setGalleryMsgIds.run(galleryMsgs.map(m => m.message_id).join(','), targetChatId, newMsg.message_id);
                        }
                    } catch (e) {
                        console.error('Failed to repost gallery on restart approval:', e.message);
                    }
                }

                // Remove the old finished post and its old gallery so only the
                // freshly reposted auction remains in the channel.
                await bot.deleteMessage(targetChatId, targetMsgId).catch(() => {});
                if (a.gallery_msg_ids) {
                    for (const oldMsgId of a.gallery_msg_ids.split(',')) {
                        await bot.deleteMessage(targetChatId, Number(oldMsgId)).catch(() => {});
                    }
                }
                // The old row is keyed by the deleted message_id — drop it so it no
                // longer surfaces in admin lists or scheduler scans.
                q.deleteAuction.run(targetChatId, targetMsgId);
                q.deleteRestartRequest.run(targetChatId, targetMsgId);
                restartOk = true;

                scheduleClose(bot, targetChatId, newMsg.message_id, newEnd);
                // Detached: alerting followers must not hold up the admin.
                notifyNewAuction(bot, targetChatId, newMsg.message_id);

                const successDate = formatInTimeZone(newEnd, TZ, 'dd.MM.yyyy HH:mm');
                await reportRestartOutcome(bot, message, t('admin.post_restart_approved', { title: a.title, date: successDate }));

                await bot.sendMessage(targetUserId, t('admin.post_restart_approved', { title: a.title, date: successDate }), { parse_mode: 'HTML' }).catch(() => {});
            } catch (e) {
                // Posting the restart failed — release the claim so it can be retried.
                console.error('Error approving auction restart:', e.message);
                q.releaseRestart.run(targetChatId, targetMsgId);
                // The query was already answered, so a second answer would never reach
                // the admin — report the failure as a message instead of silence.
                await bot.sendMessage(chatId, t('common.error_try_again'), { parse_mode: 'HTML' }).catch(() => {});
            } finally {
                // A successful restart deletes the row, taking the lock with it.
                if (!restartOk) q.unlockRestart.run(targetChatId, targetMsgId);
            }
        }

        if (data.startsWith('adm_res_reject:')) {
            if (!isAdmin(from.id)) return bot.answerCallbackQuery(query.id, { text: t('admin.insufficient_permissions'), show_alert: true }).catch(() => {});
            
            const [, userIdParam, targetChatIdParam, targetMsgIdParam] = data.split(':');
            const targetUserId = Number(userIdParam);
            const targetChatId = Number(targetChatIdParam);
            const targetMsgId = Number(targetMsgIdParam);

            const a = q.getAuction.get(targetChatId, targetMsgId);

            // Claim the request so it can't also be approved/rejected by another admin.
            // A missing row means another admin already approved it: the approval
            // reposts the auction under a new message_id and drops the old row, so
            // there is nothing left to reject.
            if (!a || q.claimRestart.run(targetChatId, targetMsgId).changes === 0) {
                await bot.answerCallbackQuery(query.id, { text: t('admin.restart_already_handled'), show_alert: true }).catch(() => {});
                await reportRestartOutcome(bot, message, t('admin.restart_already_handled'));
                return;
            }

            q.deleteRestartRequest.run(targetChatId, targetMsgId);
            await bot.answerCallbackQuery(query.id).catch(() => {});

            await reportRestartOutcome(bot, message, t('admin.post_restart_rejected', { title: a.title }));

            await bot.sendMessage(targetUserId, t('admin.post_restart_rejected', { title: a.title }), { parse_mode: 'HTML' }).catch(() => {});
        }

        if (data === 'adm_list') {
            if (!isAdmin(from.id)) return bot.answerCallbackQuery(query.id, { text: t('admin.insufficient_permissions'), show_alert: true }).catch(() => {});
            bot.answerCallbackQuery(query.id).catch(() => {});

            // Always delete if previous message had a photo, ensuring text-only panel
            const isPhoto = !!message.photo;

            await cleanupReview(bot, chatId, from.id, { keepMsgId: isPhoto ? null : messageId });
            adminSessions.delete(from.id);

            await sendAdminPanel(bot, chatId, !isPhoto, messageId);
        }

        if (data === 'adm_pending') {
            if (!isAdmin(from.id)) return bot.answerCallbackQuery(query.id, { text: t('admin.insufficient_permissions'), show_alert: true }).catch(() => {});
            bot.answerCallbackQuery(query.id).catch(() => {});

            await cleanupReview(bot, chatId, from.id, { keepMsgId: messageId });
            adminSessions.delete(from.id);

            const pending = q.getPendingAuctions.all();
            const pendingText = pending.length > 0
                ? t('admin.pending_auctions_header')
                : t('admin.no_pending_auctions');
            const pendingKb = makeAdminPendingKb(pending, q.getRestartRequests.all().length);
            await showAdminList(bot, message, pendingText, pendingKb);
        }

        if (data === 'adm_restart_queue') {
            if (!isAdmin(from.id)) return bot.answerCallbackQuery(query.id, { text: t('admin.insufficient_permissions'), show_alert: true }).catch(() => {});
            bot.answerCallbackQuery(query.id).catch(() => {});

            await showRestartQueue(bot, message);
        }

        if (data.startsWith('adm_rq_view:')) {
            if (!isAdmin(from.id)) return bot.answerCallbackQuery(query.id, { text: t('admin.insufficient_permissions'), show_alert: true }).catch(() => {});

            const [, chatIdParam, msgIdParam] = data.split(':');
            const r = q.getRestartRequest.get(Number(chatIdParam), Number(msgIdParam));
            if (!r) return bot.answerCallbackQuery(query.id, { text: t('admin.restart_already_handled'), show_alert: true }).catch(() => {});
            bot.answerCallbackQuery(query.id).catch(() => {});

            const text = t('admin.post_restart_request', {
                user_id: r.user_id,
                user_href: userHref(r.user_id),
                name: r.user_name || r.user_id,
                link: getAuctionLink(r.chat_id, r.message_id),
                title: r.title,
                price: r.min_bid,
                step: r.step,
                duration: r.duration_days,
                time: r.hour,
                cur: getCurrency()
            });
            const kb = makeAdminRestartRequestKb(r.user_id, r.chat_id, r.message_id, r, true);
            await showAdminList(bot, message, text, kb);
        }

        if (data.startsWith('adm_pen_view:')) {
            if (!isAdmin(from.id)) return bot.answerCallbackQuery(query.id, { text: t('admin.insufficient_permissions'), show_alert: true }).catch(() => {});
            bot.answerCallbackQuery(query.id).catch(() => {});

            const id = data.split(':')[1];
            const p = q.getPendingAuction.get(id);
            if (!p) return bot.sendMessage(chatId, "Not found.");

            // A card left over from a lot viewed earlier would otherwise stay up
            // with its own buttons once this one replaces it.
            await cleanupReview(bot, chatId, from.id, { keepMsgId: messageId });

            const userContact = formatUserLinkById(p.user_id);
            let headerText = t('admin.pending_auction_view_header', { contact: userContact });
            if (p.category) headerText += '\n' + t('admin.category_line', { category: escapeHtml(p.category) });
            // How the submitter has done as a seller and a buyer so far. After
            // the lot itself: a 1024-character caption is cut from the end, and
            // the lot is what the admin is reviewing.
            let ratingText = t('rating.admin_user_line', { summary: formatRatingSummary(p.user_id) });
            const comments = formatRecentComments(p.user_id);
            if (comments) ratingText += '\n' + comments;

            // Shows the end time the lot would get if approved now.
            const text = headerText + '\n\n' + buildAuctionText({ ...p, end_at: pendingEndAt(p) }, true, false) + '\n\n' + ratingText;

            const photoIds = p.photo_ids ? p.photo_ids.split(',') : [];
            if (photoIds.length > 0) {
                // If it's already a photo message with caption, we might want to update it
                // But adm_pen_view: usually sends a NEW message with the photo.
                // If we are coming from 'adm_pending' list, we are editing the message.
                try {
                    await bot.deleteMessage(chatId, messageId).catch(() => {});
                } catch (e) {}
                
                const sentMsg = await bot.sendPhoto(chatId, photoIds[0], {
                    caption: truncateCaption(text),
                    parse_mode: 'HTML',
                    reply_markup: makeAdminPendingViewKb(id)
                });

                adminSessions.set(from.id, {
                    ...adminSessions.get(from.id),
                    card_msg_id: sentMsg.message_id,
                    gallery_msg_ids: []
                });

                if (photoIds.length > 1) {
                    const galleryMsgs = await sendAuctionGallery(bot, chatId, photoIds, sentMsg.message_id);
                    if (galleryMsgs && Array.isArray(galleryMsgs)) {
                        adminSessions.set(from.id, { 
                            ...adminSessions.get(from.id),
                            gallery_msg_ids: galleryMsgs.map(m => m.message_id)
                        });
                    }
                }
            } else {
                let cardMsgId = messageId;
                try {
                    await safeEditMessage(bot, chatId, messageId, text, {
                        parse_mode: 'HTML',
                        reply_markup: makeAdminPendingViewKb(id)
                    });
                } catch (e) {
                    const sentMsg = await bot.sendMessage(chatId, text, {
                        parse_mode: 'HTML',
                        reply_markup: makeAdminPendingViewKb(id)
                    });
                    cardMsgId = sentMsg.message_id;
                }
                adminSessions.set(from.id, {
                    ...adminSessions.get(from.id),
                    card_msg_id: cardMsgId,
                    gallery_msg_ids: []
                });
            }
        }

        if (data.startsWith('adm_pen_approve:')) {
            if (!isAdmin(from.id)) return bot.answerCallbackQuery(query.id, { text: t('admin.insufficient_permissions'), show_alert: true }).catch(() => {});
            const id = data.split(':')[1];
            const p = q.getPendingAuction.get(id);
            if (!p) return bot.answerCallbackQuery(query.id, { text: "Not found." }).catch(() => {});

            // Idempotency guard: claim the pending auction synchronously, before
            // any await. A rapid second click (or duplicate callback delivery)
            // would otherwise re-read it as still 'pending' and post the auction
            // to the channel twice.
            if (p.status !== 'pending') {
                return bot.answerCallbackQuery(query.id, { text: t('admin.pending_auction_already_handled'), show_alert: true }).catch(() => {});
            }

            // Submitted before its author was banned: a banned user must not get
            // a lot into the channel, so it can only be rejected now.
            if (isBanned(p.user_id)) {
                return bot.answerCallbackQuery(query.id, { text: t('ban.author_banned_alert'), show_alert: true }).catch(() => {});
            }

            // The duration runs from approval, so the end time is fixed now.
            const endDate = pendingEndAt(p);

            // Only submissions from before the duration was stored carry a fixed
            // end time, which may have passed during review. Posting it would put
            // a lot in the channel that node-schedule never closes (it skips past
            // dates), so reject it and tell the owner to resubmit.
            if (endDate <= new Date()) {
                q.updatePendingAuctionStatus.run('rejected', id);
                const endAt = formatInTimeZone(endDate, TZ, 'dd.MM.yyyy HH:mm');
                const notification = t('admin.pending_auction_rejected_reason', { reason: t('admin.pending_auction_reject_reason_expired') })
                    + '\n\n' + t('admin.pending_auction_reject_reason_expired_details', { end_at: endAt });

                await cleanupReview(bot, chatId, from.id);
                adminSessions.delete(from.id);
                await bot.answerCallbackQuery(query.id, { text: t('admin.pending_auction_expired_alert', { end_at: endAt }), show_alert: true }).catch(() => {});
                await bot.sendMessage(p.user_id, notification, { parse_mode: 'HTML' }).catch(() => {});
                await sendPendingQueue(bot, chatId).catch(e => console.error('Failed to show pending queue:', e.message));
                return;
            }

            q.updatePendingAuctionStatus.run('approved', id);

            await cleanupReview(bot, chatId, from.id);
            adminSessions.delete(from.id);

            let posted = false;
            // Hoisted so the catch below can report which channel message was left
            // orphaned when a step after the send fails.
            let sentMsg = null;
            let channelId = null;
            try {
                channelId = getChannelId();
                const auctionPost = buildAuctionText({ ...p, end_at: endDate.toISOString() });

                const photoIds = p.photo_ids ? p.photo_ids.split(',') : [];

                // Posted without a keyboard: the buttons encode the message_id
                // Telegram only assigns on send, so they're attached below.
                if (photoIds.length > 0) {
                    sentMsg = await bot.sendPhoto(channelId, photoIds[0], {
                        caption: truncateCaption(auctionPost),
                        parse_mode: 'HTML'
                    });
                } else {
                    sentMsg = await bot.sendMessage(channelId, auctionPost, {
                        parse_mode: 'HTML'
                    });
                }

                // Insert synchronously right after the send (before any further
                // await) so the row with the real message_id exists before
                // Telegram's channel_post update for this message can race in.
                q.insertAuction.run({
                    chat_id: channelId,
                    message_id: sentMsg.message_id,
                    title: p.title,
                    full_text: auctionPost,
                    photo_id: photoIds[0] || null,
                    photo_ids: photoIds.length > 0 ? photoIds.join(',') : null,
                    min_bid: p.min_bid,
                    step: p.step,
                    current_price: p.min_bid,
                    admin_contact: p.user_id ? `tg://user?id=${p.user_id}` : getContactNickname(),
                    end_at: endDate.toISOString(),
                    is_continuous: p.is_continuous,
                    continuous_minutes: p.continuous_minutes,
                    creator_id: p.user_id,
                    category: p.category || null
                });
                posted = true;

                verifyAuctionStored('pending_approval', channelId, sentMsg.message_id, {
                    pending_id: Number(id),
                    creator_id: p.user_id,
                    approved_by: from.id,
                    photo_count: photoIds.length
                });

                // Now that the message_id exists, give the post its buttons.
                await attachAuctionKeyboard(bot, {
                    source: 'pending_approval',
                    chatId: channelId,
                    messageId: sentMsg.message_id,
                    price: p.min_bid,
                    extra: { pending_id: Number(id), creator_id: p.user_id }
                });

                if (photoIds.length > 1) {
                    const galleryMsgs = await sendAuctionGallery(bot, channelId, photoIds, sentMsg.message_id);
                    if (Array.isArray(galleryMsgs) && galleryMsgs.length > 0) {
                        q.setGalleryMsgIds.run(galleryMsgs.map(m => m.message_id).join(','), channelId, sentMsg.message_id);
                    }
                }

                scheduleClose(bot, channelId, sentMsg.message_id, endDate);
                // Detached: alerting followers must not hold up the admin.
                notifyNewAuction(bot, channelId, sentMsg.message_id);

                await bot.answerCallbackQuery(query.id, { text: t('admin.pending_auction_alert_approved') }).catch(() => {});
                await bot.sendMessage(p.user_id, t('admin.pending_auction_approved')).catch(() => {});
                await sendPendingQueue(bot, chatId).catch(e => console.error('Failed to show pending queue:', e.message));
            } catch (e) {
                if (posted) {
                    // The auction is live and its row stored; what failed was a
                    // follow-up — the gallery send, usually a dropped connection.
                    // It runs before the close timer and the alerts, so finish
                    // those here and report the approval as the success it is.
                    logWarn('auction_post_followup_failed', {
                        source: 'pending_approval',
                        pending_id: Number(id),
                        creator_id: p.user_id,
                        channel_id: channelId,
                        channel_message_id: sentMsg.message_id,
                        error: e
                    });
                    scheduleClose(bot, channelId, sentMsg.message_id, endDate);
                    notifyNewAuction(bot, channelId, sentMsg.message_id);
                    await bot.answerCallbackQuery(query.id, { text: t('admin.pending_auction_alert_approved') }).catch(() => {});
                    await bot.sendMessage(p.user_id, t('admin.pending_auction_approved')).catch(() => {});
                    await sendPendingQueue(bot, chatId).catch(err => console.error('Failed to show pending queue:', err.message));
                    return;
                }
                console.error(e);
                // `posted` only covers the insert. If the send succeeded but the
                // insert (or anything before it) threw, the post is live in the
                // channel with no row behind it — its buttons will report
                // "auction not found" until someone deletes the message.
                logError('auction_post_failed', {
                    source: 'pending_approval',
                    pending_id: Number(id),
                    creator_id: p.user_id,
                    channel_message_id: sentMsg?.message_id ?? null,
                    row_inserted: posted,
                    orphaned_channel_post: Boolean(sentMsg) && !posted,
                    error: e
                });
                // No auction row: roll the claim back so the admin can retry.
                q.updatePendingAuctionStatus.run('pending', id);
                await bot.answerCallbackQuery(query.id, { text: "Error: " + e.message }).catch(() => {});
            }
        }

        if (data.startsWith('adm_pen_reject:')) {
            if (!isAdmin(from.id)) return bot.answerCallbackQuery(query.id, { text: t('admin.insufficient_permissions'), show_alert: true }).catch(() => {});
            const id = data.split(':')[1];
            const p = q.getPendingAuction.get(id);
            if (!p) return bot.answerCallbackQuery(query.id, { text: "Not found." }).catch(() => {});

            // Another admin may have approved or rejected it while this card was
            // open — don't start a rejection flow for a settled auction.
            if (p.status !== 'pending') {
                return bot.answerCallbackQuery(query.id, { text: t('admin.pending_auction_already_handled'), show_alert: true }).catch(() => {});
            }

            bot.answerCallbackQuery(query.id).catch(() => {});
            
            // The card stays: it's edited into the reason prompt below, and the
            // branch that settles the rejection removes it.
            await cleanupReview(bot, chatId, from.id, { keepMsgId: messageId });
            adminSessions.set(from.id, { pending_id: id, card_msg_id: messageId });

            // Older rows may have a title built from truncated raw HTML (e.g. a
            // dangling "<b>"); strip tags so the prompt's own <b> wrapper stays valid.
            const text = t('admin.pending_auction_reject_prompt', { title: stripHtml(p.title) });
            await safeEditMessage(bot, chatId, messageId, text, {
                parse_mode: 'HTML',
                reply_markup: makeAdminPendingRejectKb(id)
            });
        }

        if (data.startsWith('adm_pen_reject_confirm:')) {
            if (!isAdmin(from.id)) return bot.answerCallbackQuery(query.id, { text: t('admin.insufficient_permissions'), show_alert: true }).catch(() => {});
            const id = data.split(':')[1];
            const p = q.getPendingAuction.get(id);
            if (!p) return;

            // Claim the auction before notifying: without this a second admin (or a
            // double click) could reject one that is already approved and live in
            // the channel, telling the user it was rejected.
            if (p.status !== 'pending') {
                return bot.answerCallbackQuery(query.id, { text: t('admin.pending_auction_already_handled'), show_alert: true }).catch(() => {});
            }

            await cleanupReview(bot, chatId, from.id);
            adminSessions.delete(from.id);
            q.updatePendingAuctionStatus.run('rejected', id);
            await bot.answerCallbackQuery(query.id, { text: t('admin.pending_auction_alert_rejected') }).catch(() => {});
            await bot.sendMessage(p.user_id, t('admin.pending_auction_rejected'), { parse_mode: 'HTML' }).catch(() => {});
            await sendPendingQueue(bot, chatId).catch(e => console.error('Failed to show pending queue:', e.message));
        }

        if (data.startsWith('adm_pen_reject_reason:')) {
            if (!isAdmin(from.id)) return bot.answerCallbackQuery(query.id, { text: t('admin.insufficient_permissions'), show_alert: true }).catch(() => {});
            const [, id, indexStr] = data.split(':');
            const p = q.getPendingAuction.get(id);
            if (!p) return bot.answerCallbackQuery(query.id, { text: "Not found." }).catch(() => {});

            // Same race as the plain confirm above: an already-settled auction must
            // not send the user a rejection.
            if (p.status !== 'pending') {
                return bot.answerCallbackQuery(query.id, { text: t('admin.pending_auction_already_handled'), show_alert: true }).catch(() => {});
            }

            // The callback carries a 1-based index into the predefined reasons.
            const preset = REJECT_REASONS[Number(indexStr) - 1];
            if (!preset) return bot.answerCallbackQuery(query.id, { text: t('common.error_try_again'), show_alert: true }).catch(() => {});

            // Short label as the reason line, plus the optional how-to-fix note.
            let notification = t('admin.pending_auction_rejected_reason', { reason: t(preset.label) });
            if (preset.details) notification += '\n\n' + t(preset.details);
            // "Read the rules" is only actionable with the link, and the link is
            // optional in settings — skip the line when it isn't configured.
            const rulesLink = preset.showRules ? q.getSetting.get('RULES_LINK')?.value : null;
            if (rulesLink) notification += '\n\n' + t('admin.pending_auction_reject_rules_link', { link: rulesLink });

            await cleanupReview(bot, chatId, from.id);
            adminSessions.delete(from.id);
            q.updatePendingAuctionStatus.run('rejected', id);
            await bot.answerCallbackQuery(query.id, { text: t('admin.pending_auction_alert_rejected') }).catch(() => {});
            await bot.sendMessage(p.user_id, notification, { parse_mode: 'HTML' }).catch(() => {});
            await sendPendingQueue(bot, chatId).catch(e => console.error('Failed to show pending queue:', e.message));
        }

        if (data === 'adm_pen_reject_cancel') {
            if (!isAdmin(from.id)) return bot.answerCallbackQuery(query.id, { text: t('admin.insufficient_permissions'), show_alert: true }).catch(() => {});
            await cleanupReview(bot, chatId, from.id);
            adminSessions.delete(from.id);
            bot.answerCallbackQuery(query.id, { text: t('admin.pending_auction_reject_cancelled') }).catch(() => {});
            await sendPendingQueue(bot, chatId).catch(e => console.error('Failed to show pending queue:', e.message));
        }

        if (data.startsWith('adm_active')) {
            if (!isAdmin(from.id)) return bot.answerCallbackQuery(query.id, { text: t('admin.insufficient_permissions'), show_alert: true }).catch(() => {});
            bot.answerCallbackQuery(query.id).catch(() => {});

            const page = data.includes(':') ? parseInt(data.split(':')[1]) : 0;
            const auctions = q.getActiveAuctionsPaginated.all(10, page * 10);
            const totalCount = q.countActiveAuctions.get().count;

            if (auctions.length === 0 && page === 0) {
                const noActiveText = t('admin.panel_header') + '\n\n' + t('admin.no_active_auctions');
                const noActiveKb = {
                    inline_keyboard: [[{ text: t('admin.kb.back_to_panel'), callback_data: 'adm_list' }]]
                };
                try {
                    await safeEditMessage(bot, chatId, messageId, noActiveText, {
                        parse_mode: 'HTML',
                        reply_markup: noActiveKb
                    });
                } catch (e) {
                    await bot.deleteMessage(chatId, messageId).catch(() => {});
                    await bot.sendMessage(chatId, noActiveText, {
                        parse_mode: 'HTML',
                        reply_markup: noActiveKb
                    });
                }
                return;
            }

            const activeHeaderText = t('admin.panel_header') + '\n\n' + t('admin.active_auctions_header');
            const activeHeaderKb = makeAdminActiveKb(auctions, page, totalCount);
            try {
                await safeEditMessage(bot, chatId, messageId, activeHeaderText, {
                    parse_mode: 'HTML',
                    reply_markup: activeHeaderKb
                });
            } catch (e) {
                await bot.deleteMessage(chatId, messageId).catch(() => {});
                await bot.sendMessage(chatId, activeHeaderText, {
                    parse_mode: 'HTML',
                    reply_markup: activeHeaderKb
                });
            }
        }

        if (data === 'adm_fix_kb') {
            if (!isAdmin(from.id)) return bot.answerCallbackQuery(query.id, { text: t('admin.insufficient_permissions'), show_alert: true }).catch(() => {});
            if (isKeyboardSweepRunning()) {
                return bot.answerCallbackQuery(query.id, { text: t('admin.fix_kb_running'), show_alert: true }).catch(() => {});
            }

            // The sweep is paced at one edit every few seconds, so it can take
            // minutes: answer now and report when it's done.
            const count = q.countActiveAuctions.get().count;
            const minutes = Math.max(1, Math.ceil(count * 3 / 60));
            await bot.answerCallbackQuery(query.id, { text: t('admin.fix_kb_started', { count, minutes }), show_alert: true }).catch(() => {});

            restoreAuctionKeyboards(bot)
                .then(result => {
                    if (!result) return bot.sendMessage(chatId, t('admin.fix_kb_running'));
                    return bot.sendMessage(chatId, t('admin.fix_kb_done', result), { parse_mode: 'HTML' });
                })
                .catch(e => logError('auction_keyboard_sweep_failed', { source: 'admin_panel', user_id: from.id, error: e }));
            return;
        }

        if (data.startsWith('adm_finished')) {
            if (!isAdmin(from.id)) return bot.answerCallbackQuery(query.id, { text: t('admin.insufficient_permissions'), show_alert: true }).catch(() => {});
            bot.answerCallbackQuery(query.id).catch(() => {});

            const page = data.includes(':') ? parseInt(data.split(':')[1]) : 0;
            const auctions = q.getFinishedAuctionsPaginated.all(10, page * 10);
            const totalCount = q.countFinishedAuctions.get().count;

            if (auctions.length === 0 && page === 0) {
                const noFinishedText = t('admin.panel_header') + '\n\n' + t('admin.no_finished_auctions');
                const noFinishedKb = {
                    inline_keyboard: [[{ text: t('admin.kb.back_to_panel'), callback_data: 'adm_list' }]]
                };
                try {
                    await safeEditMessage(bot, chatId, messageId, noFinishedText, {
                        parse_mode: 'HTML',
                        reply_markup: noFinishedKb
                    });
                } catch (e) {
                    await bot.deleteMessage(chatId, messageId).catch(() => {});
                    await bot.sendMessage(chatId, noFinishedText, {
                        parse_mode: 'HTML',
                        reply_markup: noFinishedKb
                    });
                }
                return;
            }

            const finishedHeaderText = t('admin.panel_header') + '\n\n' + t('admin.finished_auctions_header');
            const finishedHeaderKb = makeAdminFinishedKb(auctions, page, totalCount);
            try {
                await safeEditMessage(bot, chatId, messageId, finishedHeaderText, {
                    parse_mode: 'HTML',
                    reply_markup: finishedHeaderKb
                });
            } catch (e) {
                await bot.deleteMessage(chatId, messageId).catch(() => {});
                await bot.sendMessage(chatId, finishedHeaderText, {
                    parse_mode: 'HTML',
                    reply_markup: finishedHeaderKb
                });
            }
        }

        const viewMatch = data.match(/^adm_view:(.+):(.+)$/);
        if (viewMatch) {
            if (!isAdmin(from.id)) return bot.answerCallbackQuery(query.id, { text: t('admin.insufficient_permissions'), show_alert: true }).catch(() => {});
            bot.answerCallbackQuery(query.id).catch(() => {});

            const targetChatId = Number(viewMatch[1]);
            const targetMsgId = Number(viewMatch[2]);

            const shown = await sendAdminAuctionView(bot, chatId, messageId, targetChatId, targetMsgId);
            if (!shown) {
                logAuctionNotFound('adm_view', targetChatId, targetMsgId, { user_id: from.id });
                await bot.sendMessage(chatId, t('bid.not_found'), { parse_mode: 'HTML' }).catch(() => {});
            }
        }

        const restartMatch = data.match(/^adm_restart:(.+):(.+)$/);
        if (restartMatch) {
            if (!isAdmin(from.id)) return bot.answerCallbackQuery(query.id, { text: t('admin.insufficient_permissions'), show_alert: true }).catch(() => {});

            const targetChatId = Number(restartMatch[1]);
            const targetMsgId = Number(restartMatch[2]);
            const a = q.getAuction.get(targetChatId, targetMsgId);

            // Every bail-out below answers the query itself. Answering it up front
            // (as this handler used to) swallows those alerts — Telegram shows only
            // the first answer — so a refused restart looked like a dead button.
            if (!a) {
                logAuctionNotFound('adm_restart', targetChatId, targetMsgId, { user_id: from.id });
                return bot.answerCallbackQuery(query.id, { text: t('bid.not_found'), show_alert: true }).catch(() => {});
            }
            if (a.status !== 'finished') {
                return bot.answerCallbackQuery(query.id, { text: t('admin.restart_only_finished'), show_alert: true }).catch(() => {});
            }

            // Take the in-flight lock so two admins (or a double tap) can't post the
            // restart twice. Deliberately not restart_handled: that flag permanently
            // records a settled restart *request*, so guarding the panel button with
            // it left the button dead for good once a request had been rejected.
            if (q.lockRestart.run(targetChatId, targetMsgId).changes === 0) {
                return bot.answerCallbackQuery(query.id, { text: t('admin.restart_in_progress'), show_alert: true }).catch(() => {});
            }

            bot.answerCallbackQuery(query.id).catch(() => {});

            let restartOk = false;
            try {
                // Everything below runs inside the try so that a throw — an unparsable
                // end_at reaching formatInTimeZone, say — still releases the lock.
                const originalEnd = new Date(a.end_at);
                const newEnd = new Date();
                newEnd.setDate(newEnd.getDate() + 4);
                newEnd.setHours(originalEnd.getHours(), originalEnd.getMinutes(), originalEnd.getSeconds(), originalEnd.getMilliseconds());

                const newEndStr = formatInTimeZone(newEnd, TZ, 'dd.MM');
                const newTimeStr = formatInTimeZone(newEnd, TZ, 'HH:mm');

                // Find the line that starts with what's in admin.auction_end_date_text ("Завершення аукціону")
                const endDateText = q.getSetting.get('AUCTION_END_DATE_TEXT')?.value || t('parse.defaults.end_date');
                const reEnd = new RegExp(`(${endDateText.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}:?\\s*)[0-3]?\\d\\.[01]?\\d\\s*о\\s*[0-2]?\\d:[0-5]\\d`, 'i');

                let updatedFullText;
                if (reEnd.test(a.full_text)) {
                    updatedFullText = a.full_text.replace(reEnd, `$1${newEndStr} о ${newTimeStr}`);
                } else {
                    // If regex doesn't match for some reason, we might need a more generic fallback 
                    const fallbackRe = /([0-3]?\d\.[01]?\d)\s*о\s*([0-2]?\d:[0-5]\d)/;
                    if (fallbackRe.test(a.full_text)) {
                        updatedFullText = a.full_text.replace(fallbackRe, `${newEndStr} о ${newTimeStr}`);
                    } else {
                        updatedFullText = a.full_text;
                    }
                }

                // Restart makes the auction active again — retag the header
                // (#завершений → #активний) to match the new state. setStatusTag drops
                // any existing tags first, so a post carrying a stray tag from an older
                // restart ends up with a single #активний instead of two.
                updatedFullText = setStatusTag(updatedFullText, 'active');

                // All photos of the auction (main + additional). Fall back to the
                // single main photo_id for auctions posted before photo_ids was tracked.
                const photoIds = a.photo_ids ? a.photo_ids.split(',') : (a.photo_id ? [a.photo_id] : []);

                // Posted without a keyboard: the buttons encode the message_id
                // Telegram only assigns on send, so they're attached below.
                let newMsg;
                if (a.photo_id) {
                    newMsg = await bot.sendPhoto(targetChatId, a.photo_id, {
                        caption: truncateCaption(updatedFullText),
                        parse_mode: 'HTML'
                    });
                } else {
                    newMsg = await bot.sendMessage(targetChatId, updatedFullText, {
                        parse_mode: 'HTML'
                    });
                }

                // Insert synchronously right after the send (before any further
                // await) so the row with the real message_id exists before the
                // channel_post update for this message can race in.
                q.insertAuction.run({
                    chat_id: targetChatId,
                    message_id: newMsg.message_id,
                    title: a.title,
                    full_text: updatedFullText,
                    photo_id: a.photo_id,
                    photo_ids: a.photo_ids || null,
                    min_bid: a.min_bid,
                    step: a.step,
                    current_price: a.min_bid,
                    admin_contact: a.admin_contact,
                    end_at: newEnd.toISOString(),
                    is_continuous: a.is_continuous,
                    continuous_minutes: a.continuous_minutes,
                    creator_id: a.creator_id,
                    category: a.category || null
                });

                verifyAuctionStored('admin_restart', targetChatId, newMsg.message_id, {
                    creator_id: a.creator_id,
                    restarted_by: from.id,
                    replaced_message_id: targetMsgId
                });

                // Now that the message_id exists, give the post its buttons.
                await attachAuctionKeyboard(bot, {
                    source: 'admin_restart',
                    chatId: targetChatId,
                    messageId: newMsg.message_id,
                    price: a.min_bid,
                    extra: { restarted_by: from.id, replaced_message_id: targetMsgId }
                });

                // Repost the additional photos as a gallery under the new post and
                // remember their message_ids so a future restart can clean them up.
                if (photoIds.length > 1) {
                    try {
                        const galleryMsgs = await sendAuctionGallery(bot, targetChatId, photoIds, newMsg.message_id);
                        if (Array.isArray(galleryMsgs) && galleryMsgs.length > 0) {
                            q.setGalleryMsgIds.run(galleryMsgs.map(m => m.message_id).join(','), targetChatId, newMsg.message_id);
                        }
                    } catch (e) {
                        console.error('Failed to repost gallery on restart:', e.message);
                    }
                }

                // Remove the old finished post and its old gallery so only the
                // freshly reposted auction remains in the channel.
                await bot.deleteMessage(targetChatId, targetMsgId).catch(() => {});
                if (a.gallery_msg_ids) {
                    for (const oldMsgId of a.gallery_msg_ids.split(',')) {
                        await bot.deleteMessage(targetChatId, Number(oldMsgId)).catch(() => {});
                    }
                }
                // The old row is keyed by the deleted message_id — drop it so it no
                // longer surfaces in admin lists or scheduler scans. This takes the
                // in-flight lock with it.
                q.deleteAuction.run(targetChatId, targetMsgId);
                q.deleteRestartRequest.run(targetChatId, targetMsgId);
                restartOk = true;

                scheduleClose(bot, targetChatId, newMsg.message_id, newEnd);
                // Detached: alerting followers must not hold up the admin.
                notifyNewAuction(bot, targetChatId, newMsg.message_id);

                // Already restarted at this point — never let the confirmation itself
                // fail the whole thing and tell the admin to try again.
                await bot.sendMessage(chatId, t('admin.restart_success', {
                    title: a.title,
                    date: formatInTimeZone(newEnd, TZ, 'dd.MM.yyyy HH:mm')
                }), { parse_mode: 'HTML' }).catch(() => {});
                await sendAdminPanel(bot, chatId, true, messageId).catch(() => {});
            } catch (e) {
                // The query was already answered, so a second answer would never reach
                // the admin — report the failure as a message instead of silence.
                console.error('Error restarting auction:', e.message);
                logError('admin_restart_failed', {
                    chat_id: targetChatId,
                    message_id: targetMsgId,
                    error: e
                });
                await bot.sendMessage(chatId, t('common.error_try_again'), { parse_mode: 'HTML' }).catch(() => {});
            } finally {
                // Release the lock if the restart didn't get as far as replacing the
                // row, so the admin can simply press the button again.
                if (!restartOk) q.unlockRestart.run(targetChatId, targetMsgId);
            }
        }

        const finishNowMatch = data.match(/^adm_finish_now:(.+):(.+)$/);
        if (finishNowMatch) {
            if (!isAdmin(from.id)) return bot.answerCallbackQuery(query.id, { text: t('admin.insufficient_permissions'), show_alert: true }).catch(() => {});
            bot.answerCallbackQuery(query.id).catch(() => {});

            const targetChatId = Number(finishNowMatch[1]);
            const targetMsgId = Number(finishNowMatch[2]);
            const a = q.getAuction.get(targetChatId, targetMsgId);

            if (!a) {
                try {
                    return bot.answerCallbackQuery(query.id, { text: t('bid.not_found'), show_alert: true });
                } catch (e) {
                    console.error('Error answering adm_finish_now not_found callback:', e.message);
                    return;
                }
            }
            if (a.status !== 'active') {
                try {
                    return bot.answerCallbackQuery(query.id, { text: 'Only active auctions can be finished', show_alert: true });
                } catch (e) {
                    console.error('Error answering adm_finish_now not_active callback:', e.message);
                    return;
                }
            }

            await closeAuction(bot, targetChatId, targetMsgId, true);

            await bot.sendMessage(chatId, t('admin.finish_success', { title: a.title }), { parse_mode: 'HTML' });
            await sendAdminPanel(bot, chatId, true, messageId);
        }

        const undoBidMatch = data.match(/^adm_undo_bid:(.+):(.+)$/);
        if (undoBidMatch) {
            if (!isAdmin(from.id)) return bot.answerCallbackQuery(query.id, { text: t('admin.insufficient_permissions'), show_alert: true }).catch(() => {});

            const targetChatId = Number(undoBidMatch[1]);
            const targetMsgId = Number(undoBidMatch[2]);
            
            const res = undoLastBidTransaction(targetChatId, targetMsgId);

            // The outcome goes into the callback answer rather than a chat message:
            // the admin stays on the auction card and can remove the next bid
            // straight away instead of walking back down from the panel.
            if (!res.success) {
                const errorKey = { no_bids: 'admin.undo_bid_no_bids', second_chance: 'second_chance.undo_blocked' }[res.reason] || 'bid.not_found';
                return bot.answerCallbackQuery(query.id, { text: stripHtml(t(errorKey)), show_alert: true }).catch(() => {});
            }

            bot.answerCallbackQuery(query.id, {
                text: stripHtml(t('admin.undo_bid_success', { price: res.newPrice, cur: getCurrency() }))
            }).catch(() => {});

            const auctionLink = getAuctionLink(targetChatId, targetMsgId);

            // 1. Notify the user whose bid was removed
            try {
                await bot.sendMessage(res.removedBidUserId, t('bid.bid_removed_notify', {
                    link: auctionLink,
                    title: res.auctionTitle
                }), { parse_mode: 'HTML' });
            } catch (err) {
                console.error(`Failed to notify user ${res.removedBidUserId} about removed bid:`, err.message);
            }

            // 2. Update channel post keyboard
            try {
                const a = q.getAuction.get(targetChatId, targetMsgId);
                let newKb;
                if (a.status === 'active') {
                    newKb = makeKb(targetChatId, targetMsgId, res.newPrice, res.participantsCount);
                    
                    // Notify new leader if any
                    if (res.newLeaderId) {
                        try {
                            await bot.sendMessage(res.newLeaderId, t('bid.new_winner_notify', {
                                link: auctionLink,
                                title: res.auctionTitle,
                                price: res.newPrice,
                                cur: getCurrency()
                            }), { parse_mode: 'HTML' });
                        } catch (err) {
                            console.error(`Failed to notify new leader ${res.newLeaderId} in active auction:`, err.message);
                        }
                    }
                } else {
                    // Finished auction
                    if (res.newLeaderId) {
                        newKb = winnerKeyboard(res.newLeaderId, res.newLeaderName, res.newPrice);
                        
                        // Notify new winner
                        const nickname = a.admin_contact || getContactNickname();
                        const adminLink = formatContactLink(nickname);
                        
                        const winnerText = t('scheduler.winner_notify', {
                            link: auctionLink,
                            title: res.auctionTitle,
                            price: res.newPrice,
                            admin_link: adminLink
                        });
                        try {
                            await sendWinnerNotification(bot, res.newLeaderId, winnerText, nickname, a.photo_id);
                        } catch (err) {
                            console.error(`Failed to notify new winner ${res.newLeaderId}:`, err.message);
                        }
                    } else {
                        newKb = makeEmptyFinishKb();
                    }
                }
                await bot.editMessageReplyMarkup(newKb, { chat_id: targetChatId, message_id: targetMsgId }).catch(async (err) => {
                    if (err.message.includes('BUTTON_USER_PRIVACY_RESTRICTED')) {
                        const fallbackKb = winnerKeyboard(res.newLeaderId, res.newLeaderName, res.newPrice, false);
                        await bot.editMessageReplyMarkup(fallbackKb, { chat_id: targetChatId, message_id: targetMsgId }).catch(e => {
                            console.error(`Failed to update fallback winner keyboard after undo bid:`, e.message);
                        });
                    } else if (!err.message.includes('message is not modified')) {
                        throw err;
                    }
                });
            } catch (err) {
                console.error('Failed to update channel post keyboard after undo bid:', err.message);
            }

            // 3. Refresh the auction card in place with the new price and leader
            await sendAdminAuctionView(bot, chatId, messageId, targetChatId, targetMsgId);
        }
        
        const deleteMatch = data.match(/^adm_delete:(.+):(.+)$/);
        if (deleteMatch) {
            if (!isAdmin(from.id)) return bot.answerCallbackQuery(query.id, { text: t('admin.insufficient_permissions'), show_alert: true }).catch(() => {});
            bot.answerCallbackQuery(query.id).catch(() => {});

            const targetChatId = Number(deleteMatch[1]);
            const targetMsgId = Number(deleteMatch[2]);

            // Only the row goes away; the channel post stays up. Its buttons will
            // report "auction not found" from here on, so record who dropped it.
            const deleted = q.deleteAuction.run(targetChatId, targetMsgId).changes;
            logWarn('auction_row_deleted', {
                source: 'admin_delete',
                chat_id: targetChatId,
                message_id: targetMsgId,
                deleted_by: from.id,
                rows_deleted: deleted
            });
            cancelAuctionJobs(targetChatId, targetMsgId);

            await bot.sendMessage(chatId, "Аукціон видалено з бази даних.");
            await sendAdminPanel(bot, chatId, true, messageId);
        }
    });

    bot.on('message', async (msg) => {
        if (msg.chat.type !== 'private') return;
        if (msg.text?.startsWith('/')) return;

        const session = adminSessions.get(msg.from.id);
        if (session && session.pending_id) {
            if (!isAdmin(msg.from.id)) {
                adminSessions.delete(msg.from.id);
                return;
            }

            const reason = msg.text;
            const id = session.pending_id;
            const p = q.getPendingAuction.get(id);

            // Settled while the admin was typing the reason — approved by
            // another admin, or withdrawn by its author.
            if (p && p.status !== 'pending') {
                await cleanupReview(bot, msg.chat.id, msg.from.id);
                adminSessions.delete(msg.from.id);
                await bot.sendMessage(msg.chat.id, t('admin.pending_auction_already_handled')).catch(() => {});
                return;
            }

            if (p) {
                await cleanupReview(bot, msg.chat.id, msg.from.id);
                adminSessions.delete(msg.from.id);
                q.updatePendingAuctionStatus.run('rejected', id);
                
                await bot.sendMessage(msg.chat.id, t('admin.pending_auction_alert_rejected'), { parse_mode: 'HTML' }).catch(() => {});
                await bot.sendMessage(p.user_id, t('admin.pending_auction_rejected_reason', { reason }), { parse_mode: 'HTML' }).catch(() => {});
                await sendAdminPanel(bot, msg.chat.id, false);
            } else {
                await cleanupReview(bot, msg.chat.id, msg.from.id);
                adminSessions.delete(msg.from.id);
                await bot.sendMessage(msg.chat.id, "Auction not found.").catch(() => {});
            }
        }
    });
}

/**
 * Sends or updates the main admin panel message.
 * 
 * @param {TelegramBot} bot - Telegram bot instance.
 * @param {number} chatId - Chat ID.
 * @param {boolean} isEdit - Whether to edit the existing message instead of sending a new one.
 * @param {number} [messageId] - Message ID to edit.
 */
export async function sendAdminPanel(bot, chatId, isEdit = false, messageId = null) {
    const active = q.getAllActiveAuctions.all();
    const finished = q.getRecentlyFinishedAuctions.all();

    let text = t('admin.panel_header') + '\n\n';
    let kb = makeAdminPanelKb(q.countPendingBanRequests.get().count);

    if (active.length === 0 && finished.length === 0) {
        text += t('admin.no_auctions_in_db');
    } else {
        text += t('admin.choose_category');
    }

    if (isEdit && messageId) {
        try {
            await safeEditMessage(bot, chatId, messageId, text, { parse_mode: 'HTML', reply_markup: kb });
        } catch (e) {
            if (e.message.includes('there is no text in the message to edit')) {
                await bot.deleteMessage(chatId, messageId).catch(() => {});
                await bot.sendMessage(chatId, text, { parse_mode: 'HTML', reply_markup: kb });
            } else if (!e.message.includes('message is not modified')) {
                await bot.sendMessage(chatId, text, { parse_mode: 'HTML', reply_markup: kb });
            }
        }
    } else {
        await bot.sendMessage(chatId, text, { parse_mode: 'HTML', reply_markup: kb });
    }
}

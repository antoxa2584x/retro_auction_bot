import { q, placeBidTransaction } from '../../services/db.js';
import { makeKb, confirmBidKb, confirmManualBidKb, makeOutbidKb } from '../../utils/keyboards.js';
import { scheduleClose, closeAuction } from "../../services/scheduler.js";
import { logAuctionNotFound } from '../../services/diagnostics.js';
import { isProfileVisible } from '../../services/visibility.js';
import { isBanned } from '../../services/bans.js';
import { deliver } from '../../services/prefs.js';
import { sellerRatingLine } from './ratings.js';
import { getAuctionLink, truncateCaption } from '../../utils/utils.js';
import { t, getCurrency } from '../../services/i18n.js';
import { formatInTimeZone } from 'date-fns-tz';
import { TZ } from '../../config/env.js';

/**
 * Registers handlers for the bidding process (confirmation and placement).
 * 
 * @param {TelegramBot} bot - Telegram bot instance.
 */
export function registerBidHandlers(bot) {
    bot.on('callback_query', async (query) => {
        const { data, message, from } = query;
        const chatId = message.chat.id;
        const messageId = message.message_id;

        if (data === 'cancelbid') {
            await bot.answerCallbackQuery(query.id, { text: t('bid.cancel_bid'), show_alert: true }).catch(() => {});
            return bot.deleteMessage(chatId, messageId).catch(() => {});
        }

        const manualMatch = data.match(/^manualbid:(.+)$/);
        if (manualMatch) {
            const params = manualMatch[1];
            const [targetChatIdStr, targetMsgIdStr] = params.split(':');
            const targetChatId = Number(targetChatIdStr);
            const targetMsgId = Number(targetMsgIdStr);

            try {
                await bot.answerCallbackQuery(query.id).catch(() => {});
            } catch (e) {
                console.error('Error answering manualbid callback:', e.message);
            }
            
            const prompt = await bot.sendMessage(chatId, t('bid.manual_prompt'), {
                reply_markup: { force_reply: true }
            });

            // Reply listeners are kept by the library forever unless removed —
            // consume it on first reply and clean up abandoned prompts after 10 min.
            let cleanupTimer;
            const replyListenerId = bot.onReplyToMessage(chatId, prompt.message_id, async (replyMsg) => {
                bot.removeReplyListener(replyListenerId);
                clearTimeout(cleanupTimer);
                // Reply may be a photo/sticker/etc. with no text — guard before .trim()
                if (!replyMsg.text) {
                    return bot.sendMessage(chatId, t('bid.error_invalid_amount')).catch(() => {});
                }
                const text = replyMsg.text.trim();
                const cur = getCurrency();

                // Digits only, spaces allowed as thousands separators ("1 500").
                // Stripping every other character instead turned "1e5" into 15
                // and "-500" into 500.
                if (!/^\d[\d\s]*$/.test(text)) {
                    return bot.sendMessage(chatId, t('bid.error_invalid_amount')).catch(() => {});
                }

                const amount = Number(text.replace(/\s/g, ''));
                if (amount <= 0) {
                    return bot.sendMessage(chatId, t('bid.error_invalid_amount')).catch(() => {});
                }

                if (amount > Number.MAX_SAFE_INTEGER) {
                    return bot.sendMessage(chatId, t('bid.error_too_high')).catch(() => {});
                }

                const auction = q.getAuction.get(targetChatId, targetMsgId);
                if (!auction) {
                    logAuctionNotFound('manual_bid_amount', targetChatId, targetMsgId, { user_id: replyMsg.from.id });
                    return bot.sendMessage(chatId, t('bid.not_found')).catch(() => {});
                }

                const minBid = auction.leader_id ? auction.current_price + auction.step : auction.current_price;
                if (amount < minBid) {
                    return bot.sendMessage(chatId, t('bid.error_low_amount', { min: minBid, cur })).catch(() => {});
                }

                const messageText = t('bid.confirm_text', {
                    title: auction.full_text || auction.title,
                    price: amount
                }) + sellerRatingLine(auction);
                const replyMarkup = confirmManualBidKb(targetChatId, targetMsgId, amount);

                try {
                    if (auction.photo_id) {
                        await bot.sendPhoto(chatId, auction.photo_id, {
                            caption: truncateCaption(messageText),
                            parse_mode: 'HTML',
                            reply_markup: replyMarkup
                        });
                    } else {
                        await bot.sendMessage(chatId, messageText, {
                            parse_mode: 'HTML',
                            reply_markup: replyMarkup
                        });
                    }
                } catch (err) {
                    console.error(`Failed to send manual bid confirmation to ${chatId}:`, err.message);
                }
            });
            cleanupTimer = setTimeout(() => bot.removeReplyListener(replyListenerId), 10 * 60 * 1000);
            return;
        }

        const confMatch = data.match(/^confbid:(.+)$/);
        if (confMatch) {
            const params = confMatch[1];
            const [chatIdStr, msgIdStr, priceStr] = params.split(':');
            const target_chat_id = Number(chatIdStr);
            const target_message_id = Number(msgIdStr);
            const price = Number(priceStr);

            const user = from;

            if (isBanned(user.id)) {
                await bot.answerCallbackQuery(query.id, { text: t('ban.banned_alert_self'), show_alert: true }).catch(() => {});
                await bot.sendMessage(chatId, t('ban.banned_text'), { parse_mode: 'HTML' }).catch(() => {});
                return;
            }

            // An account with no @username gives the seller no handle to reach
            // the winner by once the auction closes. A tg://user?id= link can
            // still resolve for someone who has interacted with the bot, so the
            // forward-link probe below won't catch this on its own — check the
            // username explicitly and keep these bids out.
            if (!user.username) {
                await bot.answerCallbackQuery(query.id, { text: t('bid.no_username_alert'), show_alert: true }).catch(() => {});
                await bot.sendMessage(chatId, t('bid.no_username_text'), { parse_mode: 'HTML' }).catch(() => {});
                return;
            }

            // A hidden profile (Telegram privacy: "Forwarded Messages" set to
            // Nobody) can't be linked to, so the seller would have no way to
            // reach the winner once the auction closes. Keep those bids out
            // rather than discover the problem at hand-over time.
            if (!(await isProfileVisible(bot, user.id, chatId))) {
                await bot.answerCallbackQuery(query.id, { text: t('bid.hidden_account_alert'), show_alert: true }).catch(() => {});
                await bot.sendMessage(chatId, t('bid.hidden_account_text'), { parse_mode: 'HTML' }).catch(() => {});
                return;
            }

            const res = placeBidTransaction(target_chat_id, target_message_id, user, price);

            if (!res.success) {
                if (res.reason === 'not_found') {
                    logAuctionNotFound('bid_confirm', target_chat_id, target_message_id, { user_id: user.id, price });
                    await bot.answerCallbackQuery(query.id, { text: t('bid.not_found'), show_alert: true }).catch(() => {});
                    return bot.deleteMessage(chatId, messageId).catch(() => {});
                }

                if (res.reason === 'finished') {
                    await closeAuction(bot, target_chat_id, target_message_id);
                    await bot.answerCallbackQuery(query.id, { text: t('bid.finished'), show_alert: true }).catch(() => {});
                    await bot.deleteMessage(chatId, messageId).catch(() => {});
                    return;
                }

                if (res.reason === 'price_changed' || res.reason === 'bid_exists') {
                    const expectedPrice = res.expectedPrice;
                    const alertText = res.reason === 'bid_exists' 
                        ? t('bid.bid_exists_alert', { price, expectedPrice })
                        : t('bid.price_changed_alert', { expectedPrice });

                    await bot.answerCallbackQuery(query.id, { text: alertText, show_alert: true }).catch(() => {});
                    
                    const row = q.getAuction.get(target_chat_id, target_message_id);
                    if (!row) {
                        return bot.deleteMessage(chatId, messageId).catch(() => {});
                    }

                    const newText = t('bid.alert_with_details', {
                        alert: alertText,
                        title: row.full_text || row.title,
                        expectedPrice: expectedPrice
                    });
                    const newKb = confirmBidKb(target_chat_id, target_message_id, expectedPrice);

                    if (message.photo) {
                        await bot.editMessageCaption(newText, {
                            chat_id: chatId,
                            message_id: messageId,
                            parse_mode: 'HTML',
                            reply_markup: newKb
                        }).catch(() => {});
                    } else {
                        await bot.editMessageText(newText, {
                            chat_id: chatId,
                            message_id: messageId,
                            parse_mode: 'HTML',
                            reply_markup: newKb
                        }).catch(() => {});
                    }
                    return;
                }

                await bot.answerCallbackQuery(query.id, { text: t('common.error_try_again'), show_alert: true }).catch(() => {});
                return;
            }

            // Success
            // Reschedule the close job FIRST — before any Telegram API round-trips —
            // so the old job can't fire at the previous end time while we are still
            // updating messages (post would show the new time but close at the old one).
            if (res.timeExtended) {
                scheduleClose(bot, target_chat_id, target_message_id, new Date(res.newEndAt));
            }

            await bot.answerCallbackQuery(query.id, { text: t('bid.accepted_alert', { price }), show_alert: true }).catch(() => {});

            // Notify previous leader if outbid
            if (res.previousLeaderId && res.previousLeaderId !== user.id) {
                try {
                    const auctionLink = getAuctionLink(target_chat_id, target_message_id);
                    const outbidText = t('bid.outbid_notify', {
                        link: auctionLink,
                        title: res.auctionTitle,
                        price: price
                    });
                    const nextPrice = price + (res.auctionStep || 0);
                    const outbidKb = makeOutbidKb(target_chat_id, target_message_id, nextPrice);
                    // Keyed by lot so a night of outbids held by quiet hours
                    // arrives as just the latest one.
                    await deliver(bot, res.previousLeaderId, 'outbid', {
                        text: outbidText,
                        replyMarkup: outbidKb,
                        dedupeKey: `outbid:${target_chat_id}:${target_message_id}`
                    });
                } catch (err) {
                    console.error(`Failed to notify previous leader ${res.previousLeaderId}:`, err.message);
                }
            }

            // The bid is already saved, so a failed edit of the user's own
            // confirmation must not keep the channel post from being updated.
            const successText = t('bid.accepted_text', { price });
            const editOpts = { chat_id: chatId, message_id: messageId, parse_mode: 'HTML' };
            await (message.photo
                ? bot.editMessageCaption(successText, editOpts)
                : bot.editMessageText(successText, editOpts)
            ).catch(err => console.error(`Failed to edit bid confirmation for ${chatId}:`, err.message));

            await queuePostEdit(target_chat_id, target_message_id,
                () => refreshAuctionPost(bot, target_chat_id, target_message_id, res.timeExtended));
        }
    });
}

/**
 * Channel-post edits in flight, keyed by `chat_id:message_id`.
 *
 * Two quick bids each edit the post without waiting for the other, and Telegram
 * applies whichever edit arrives last — so the post could end up showing the
 * lower bid's price or the earlier end time. Edits of one post run one at a
 * time instead, and each builds from the row as it is when its turn comes.
 *
 * @type {Map<string, Promise<void>>}
 */
const postEditQueues = new Map();

function queuePostEdit(chat_id, message_id, fn) {
    const key = `${chat_id}:${message_id}`;
    const next = (postEditQueues.get(key) || Promise.resolve())
        .then(fn)
        .catch(err => console.error(`Failed to update auction post ${key}:`, err.message));
    postEditQueues.set(key, next);
    next.then(() => {
        if (postEditQueues.get(key) === next) postEditQueues.delete(key);
    });
    return next;
}

/**
 * Brings the channel post in line with the auction row: the bid keyboard and,
 * when a bid extended the auction, the end date in the text.
 *
 * @param {TelegramBot} bot - Telegram bot instance.
 * @param {number} chat_id - The chat ID where the auction is posted.
 * @param {number} message_id - The message ID of the auction post.
 * @param {boolean} timeExtended - Whether the bid moved the end time.
 */
async function refreshAuctionPost(bot, chat_id, message_id, timeExtended) {
    const auction = q.getAuction.get(chat_id, message_id);
    // A closed auction's post belongs to closeAuction (winner keyboard,
    // finished tag) — a late edit from here would overwrite it.
    if (!auction || auction.status !== 'active') return;

    const kb = makeKb(chat_id, message_id, auction.current_price, auction.participants_count);

    // Not extended: only the keyboard changes.
    if (!timeExtended || !auction.full_text) {
        await bot.editMessageReplyMarkup(kb, { chat_id, message_id }).catch((err) => {
            if (err.message.includes('BUTTON_USER_PRIVACY_RESTRICTED')) {
                // This can happen if makeKb is modified to include user links in buttons
                console.error(`Privacy restriction when updating keyboard for ${chat_id}:${message_id}`);
            } else if (!err.message.includes('message is not modified')) {
                console.error(`Failed to update keyboard for auction ${chat_id}:${message_id}:`, err.message);
            }
        });
        return;
    }

    // Extended: rewrite the end date and the keyboard in one edit.
    const formattedDate = formatInTimeZone(new Date(auction.end_at), TZ, 'dd.MM.yyyy HH:mm');
    const endDateLabel = q.getSetting.get('AUCTION_END_DATE_TEXT')?.value || t('parse.defaults.end_date');
    const newText = auction.full_text.split('\n').map(line => {
        if (!line.includes(endDateLabel)) return line;
        // Swap just the date so whatever surrounds it (an emoji before the
        // label, the formatting) survives; rebuild the line only when the
        // date can't be found in it.
        const swapped = line.replace(/\d{2}\.\d{2}\.\d{4} \d{2}:\d{2}/, formattedDate);
        return swapped !== line || line.includes(formattedDate)
            ? swapped
            : `${endDateLabel}: <b>${formattedDate}</b>`;
    }).join('\n');

    try {
        const opts = { chat_id, message_id, parse_mode: 'HTML', reply_markup: kb };
        if (auction.photo_id) {
            await bot.editMessageCaption(truncateCaption(newText), opts);
        } else {
            await bot.editMessageText(newText, opts);
        }
        // Save the updated text back to the DB so subsequent updates don't use the old text
        q.updateAuctionFullText.run(newText, chat_id, message_id);
    } catch (e) {
        if (!e.message.includes('message is not modified')) {
            console.error('Error updating extended auction post:', e.message);
        }
    }
}

import schedule from 'node-schedule';
import { formatInTimeZone } from 'date-fns-tz';
import { q } from '../../services/db.js';
import { t } from '../../services/i18n.js';
import { TZ, getContactNickname } from '../../config/env.js';
import { refreshWinnerKeyboard, sendWinnerNotification } from '../../services/scheduler.js';
import {
    OFFER_TTL_MS,
    canOfferSecondChance,
    getOpenOffer,
    findRunnerUp,
    createOffer,
    acceptOffer,
    declineOffer,
    isOfferExpired
} from '../../services/secondChance.js';
import { getAuctionLink, formatUserLink, formatUserLinkById, formatContactLink, truncateCaption } from '../../utils/utils.js';

/** Hours the runner-up has to answer, for the messages. */
const OFFER_TTL_HOURS = OFFER_TTL_MS / (60 * 60 * 1000);

function runnerUpName(r) {
    return r.first_name ? r.first_name + (r.last_name ? ` ${r.last_name}` : '') : null;
}

/**
 * Edits the message a button was pressed on, whether it is a photo card or text.
 */
function editPressed(bot, message, text, replyMarkup) {
    const opts = {
        chat_id: message.chat.id,
        message_id: message.message_id,
        parse_mode: 'HTML',
        ...(replyMarkup ? { reply_markup: replyMarkup } : {})
    };
    return (message.photo
        ? bot.editMessageCaption(truncateCaption(text), opts)
        : bot.editMessageText(text, { ...opts, link_preview_options: { is_disabled: true } })
    ).catch(() => {});
}

/**
 * Tells whoever sent an offer how it ended, with a button to try the next
 * bidder when it didn't go through.
 */
async function notifyOfferer(bot, offer, key) {
    const a = q.getAuction.get(offer.chat_id, offer.message_id);
    const text = t(key, {
        link: getAuctionLink(offer.chat_id, offer.message_id),
        title: a?.title || '',
        user: formatUserLinkById(offer.offered_to)
    });
    const canRetry = a && canOfferSecondChance(a, offer.offered_by) && findRunnerUp(a);
    await bot.sendMessage(offer.offered_by, text, {
        parse_mode: 'HTML',
        link_preview_options: { is_disabled: true },
        ...(canRetry ? {
            reply_markup: { inline_keyboard: [[{ text: t('second_chance.kb.offer_next'), callback_data: `sc_ask:${offer.chat_id}:${offer.message_id}` }]] }
        } : {})
    }).catch(err => console.error(`Failed to tell ${offer.offered_by} about second-chance offer ${offer.id}:`, err.message));
}

/**
 * Registers the second-chance offer flow: the seller or an admin offers a
 * finished lot to its runner-up, who accepts or declines.
 *
 * @param {TelegramBot} bot - Telegram bot instance.
 */
export function registerSecondChanceHandlers(bot) {
    // Expired offers are otherwise only noticed when someone touches them; tell
    // the sender so they can move on to the next bidder.
    schedule.scheduleJob('second-chance-expiry', '*/15 * * * *', async () => {
        for (const offer of q.getAllPendingOffers.all()) {
            if (!isOfferExpired(offer)) continue;
            if (q.settleOffer.run('expired', offer.id).changes === 1) {
                await notifyOfferer(bot, offer, 'second_chance.expired_notify');
            }
        }
    });

    bot.on('callback_query', async (query) => {
        const { data, message, from } = query;
        if (!data || !message) return;
        const chatId = message.chat.id;

        const askMatch = data.match(/^sc_ask:(-?\d+):(\d+)$/);
        if (askMatch) {
            const targetChatId = Number(askMatch[1]);
            const targetMsgId = Number(askMatch[2]);
            const a = q.getAuction.get(targetChatId, targetMsgId);
            if (!canOfferSecondChance(a, from.id)) {
                return bot.answerCallbackQuery(query.id, { text: t('second_chance.not_allowed'), show_alert: true }).catch(() => {});
            }
            const { pending } = getOpenOffer(targetChatId, targetMsgId);
            if (pending) {
                return bot.answerCallbackQuery(query.id, { text: t('second_chance.already_pending'), show_alert: true }).catch(() => {});
            }
            const runnerUp = findRunnerUp(a);
            if (!runnerUp) {
                return bot.answerCallbackQuery(query.id, { text: t('second_chance.no_runner_up'), show_alert: true }).catch(() => {});
            }
            await bot.answerCallbackQuery(query.id).catch(() => {});

            await bot.sendMessage(chatId, t('second_chance.confirm', {
                link: getAuctionLink(targetChatId, targetMsgId),
                title: a.title,
                winner: formatUserLink(a.leader_id, a.leader_name),
                runner_up: formatUserLink(runnerUp.user_id, runnerUpName(runnerUp), runnerUp.username),
                amount: runnerUp.amount,
                hours: OFFER_TTL_HOURS
            }), {
                parse_mode: 'HTML',
                link_preview_options: { is_disabled: true },
                reply_markup: {
                    inline_keyboard: [
                        [{ text: t('second_chance.kb.send'), callback_data: `sc_do:${targetChatId}:${targetMsgId}:${runnerUp.user_id}`, style: 'success' }],
                        [{ text: t('common.cancel'), callback_data: 'sc_cancel', style: 'danger' }]
                    ]
                }
            });
            return;
        }

        if (data === 'sc_cancel') {
            await bot.answerCallbackQuery(query.id).catch(() => {});
            return bot.deleteMessage(chatId, message.message_id).catch(() => {});
        }

        const doMatch = data.match(/^sc_do:(-?\d+):(\d+):(\d+)$/);
        if (doMatch) {
            const targetChatId = Number(doMatch[1]);
            const targetMsgId = Number(doMatch[2]);
            const runnerUpId = Number(doMatch[3]);
            const a = q.getAuction.get(targetChatId, targetMsgId);
            if (!canOfferSecondChance(a, from.id)) {
                await bot.answerCallbackQuery(query.id, { text: t('second_chance.not_allowed'), show_alert: true }).catch(() => {});
                return bot.deleteMessage(chatId, message.message_id).catch(() => {});
            }
            // The runner-up the sender confirmed must still be the one up next.
            const runnerUp = findRunnerUp(a);
            if (!runnerUp || runnerUp.user_id !== runnerUpId) {
                await bot.answerCallbackQuery(query.id, { text: t('second_chance.changed'), show_alert: true }).catch(() => {});
                return bot.deleteMessage(chatId, message.message_id).catch(() => {});
            }
            const res = createOffer({ a, runnerUp, offeredBy: from.id });
            if (!res.ok) {
                const key = res.reason === 'pending' ? 'second_chance.already_pending' : 'second_chance.changed';
                await bot.answerCallbackQuery(query.id, { text: t(key), show_alert: true }).catch(() => {});
                return bot.deleteMessage(chatId, message.message_id).catch(() => {});
            }
            await bot.answerCallbackQuery(query.id).catch(() => {});

            const expiresAt = formatInTimeZone(new Date(Date.now() + OFFER_TTL_MS), TZ, 'dd.MM HH:mm');
            const offerText = t('second_chance.offer', {
                link: getAuctionLink(targetChatId, targetMsgId),
                title: a.title,
                amount: runnerUp.amount,
                until: expiresAt
            });
            const offerKb = {
                inline_keyboard: [[
                    { text: t('second_chance.kb.accept', { amount: runnerUp.amount }), callback_data: `sc_acc:${res.id}`, style: 'success' },
                    { text: t('second_chance.kb.decline'), callback_data: `sc_dec:${res.id}`, style: 'danger' }
                ]]
            };
            try {
                if (a.photo_id) {
                    await bot.sendPhoto(runnerUpId, a.photo_id, { caption: truncateCaption(offerText), parse_mode: 'HTML', reply_markup: offerKb });
                } else {
                    await bot.sendMessage(runnerUpId, offerText, { parse_mode: 'HTML', reply_markup: offerKb, link_preview_options: { is_disabled: true } });
                }
            } catch (err) {
                // They blocked the bot or deleted the chat: the offer can never
                // be answered, so close it now rather than in a day.
                console.error(`Failed to send second-chance offer ${res.id} to ${runnerUpId}:`, err.message);
                q.settleOffer.run('declined', res.id);
                await editPressed(bot, message, t('second_chance.unreachable', {
                    user: formatUserLink(runnerUp.user_id, runnerUpName(runnerUp), runnerUp.username)
                }), findRunnerUp(a) ? {
                    inline_keyboard: [[{ text: t('second_chance.kb.offer_next'), callback_data: `sc_ask:${targetChatId}:${targetMsgId}` }]]
                } : undefined);
                return;
            }

            await editPressed(bot, message, t('second_chance.sent', {
                user: formatUserLink(runnerUp.user_id, runnerUpName(runnerUp), runnerUp.username),
                until: expiresAt
            }));
            return;
        }

        const accMatch = data.match(/^sc_acc:(\d+)$/);
        if (accMatch) {
            const res = acceptOffer(Number(accMatch[1]), from.id);
            if (!res.ok) {
                const key = {
                    gone: 'second_chance.gone',
                    settled: 'second_chance.gone',
                    expired: 'second_chance.expired',
                    changed: 'second_chance.gone',
                    banned: 'ban.banned_alert_self'
                }[res.reason];
                await bot.answerCallbackQuery(query.id, { text: t(key), show_alert: true }).catch(() => {});
                if (res.reason !== 'banned') await editPressed(bot, message, t(key));
                // The sender hears about an offer that ran out or was overtaken.
                if (res.reason === 'expired') await notifyOfferer(bot, res.offer, 'second_chance.expired_notify');
                return;
            }
            await bot.answerCallbackQuery(query.id).catch(() => {});

            const { offer, auction: a } = res;
            const link = getAuctionLink(a.chat_id, a.message_id);
            await refreshWinnerKeyboard(bot, a);

            await editPressed(bot, message, t('second_chance.accepted'));
            // The same message a winner gets at close, seller contact included.
            const contact = a.admin_contact || getContactNickname();
            await sendWinnerNotification(bot, from.id, t('scheduler.winner_notify', {
                link,
                title: a.title,
                price: a.current_price,
                admin_link: formatContactLink(contact)
            }), contact).catch(err => console.error(`Failed to send winner message to ${from.id}:`, err.message));

            await bot.sendMessage(offer.previous_winner_id, t('second_chance.previous_winner_notify', { link, title: a.title }), {
                parse_mode: 'HTML',
                link_preview_options: { is_disabled: true }
            }).catch(() => {});

            // The sender, the seller and every admin learn who has the lot now.
            const recipients = new Set([offer.offered_by, ...q.getAllAdmins.all().map(ad => ad.user_id)]);
            if (a.creator_id) recipients.add(a.creator_id);
            recipients.delete(from.id);
            const infoText = t('second_chance.accepted_notify', {
                link,
                title: a.title,
                user: formatUserLink(a.leader_id, a.leader_name),
                amount: a.current_price
            });
            await Promise.allSettled([...recipients].map(userId =>
                bot.sendMessage(userId, infoText, { parse_mode: 'HTML', link_preview_options: { is_disabled: true } })
                    .catch(err => console.error(`Failed to tell ${userId} about accepted offer ${offer.id}:`, err.message))
            ));
            return;
        }

        const decMatch = data.match(/^sc_dec:(\d+)$/);
        if (decMatch) {
            const res = declineOffer(Number(decMatch[1]), from.id);
            if (!res.ok) {
                await bot.answerCallbackQuery(query.id, { text: t('second_chance.gone'), show_alert: true }).catch(() => {});
                return editPressed(bot, message, t('second_chance.gone'));
            }
            await bot.answerCallbackQuery(query.id).catch(() => {});
            await editPressed(bot, message, t('second_chance.declined'));
            await notifyOfferer(bot, res.offer, 'second_chance.declined_notify');
        }
    });
}

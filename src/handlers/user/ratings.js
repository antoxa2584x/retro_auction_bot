import { q } from '../../services/db.js';
import { t } from '../../services/i18n.js';
import { isAdminUser } from '../../services/bans.js';
import { getRatingTarget, formatRatingSummary, MAX_RATING_COMMENT_LENGTH } from '../../services/ratings.js';
import { escapeHtml, getAuctionLink } from '../../utils/utils.js';

/**
 * Users who just rated and may add a comment.
 * @type {Map<number, {chatId: number, msgId: number, rateeId: number, role: string, score: number, promptChatId: number, promptMsgId: number, startedAt: number}>}
 */
const ratingSessions = new Map();

/**
 * How long the optional comment is waited for. A rater who walks away without
 * tapping Skip must not have their next unrelated message (a support request,
 * say) taken as a comment and sent to the other party.
 */
const COMMENT_WINDOW_MS = 10 * 60 * 1000;

/**
 * The seller's rating as a line for the bid confirmation, or an empty string
 * for lots with no seller to rate: admin-posted ones and those typed straight
 * into the channel.
 *
 * @param {Object} a - Auction row.
 * @returns {string}
 */
export function sellerRatingLine(a) {
    if (!a?.creator_id || isAdminUser(a.creator_id)) return '';
    return '\n\n' + t('rating.seller_line', { summary: formatRatingSummary(a.creator_id) });
}

/**
 * Registers the handlers of the "rate the buyer / rate the seller" flow.
 *
 * @param {TelegramBot} bot - Telegram bot instance.
 */
export function registerRatingHandlers(bot) {
    bot.on('callback_query', async (query) => {
        const { data, message, from } = query;
        if (!data || !message) return;
        const chatId = message.chat.id;

        const askMatch = data.match(/^rate:(-?\d+):(\d+)$/);
        if (askMatch) {
            const targetChatId = Number(askMatch[1]);
            const targetMsgId = Number(askMatch[2]);
            const a = q.getAuction.get(targetChatId, targetMsgId);
            const target = getRatingTarget(a, from.id);
            if (!target) {
                return bot.answerCallbackQuery(query.id, { text: t('rating.not_allowed'), show_alert: true }).catch(() => {});
            }
            await bot.answerCallbackQuery(query.id).catch(() => {});

            const existing = q.getRating.get(targetChatId, targetMsgId, from.id, target.rateeId);
            let text = t(target.role === 'buyer' ? 'rating.prompt_buyer' : 'rating.prompt_seller', {
                link: getAuctionLink(targetChatId, targetMsgId),
                title: a.title
            });
            if (existing) text += '\n\n' + t('rating.prompt_existing', { score: existing.score > 0 ? '👍' : '👎' });

            await bot.sendMessage(chatId, text, {
                parse_mode: 'HTML',
                link_preview_options: { is_disabled: true },
                reply_markup: {
                    inline_keyboard: [
                        [
                            { text: '👍', callback_data: `rate_set:${targetChatId}:${targetMsgId}:1`, style: 'success' },
                            { text: '👎', callback_data: `rate_set:${targetChatId}:${targetMsgId}:-1`, style: 'danger' }
                        ],
                        [{ text: t('common.cancel'), callback_data: 'rate_cancel' }]
                    ]
                }
            });
            return;
        }

        const setMatch = data.match(/^rate_set:(-?\d+):(\d+):(-?1)$/);
        if (setMatch) {
            const targetChatId = Number(setMatch[1]);
            const targetMsgId = Number(setMatch[2]);
            const score = Number(setMatch[3]);
            // Re-checked: the lot may have changed hands since the prompt.
            const a = q.getAuction.get(targetChatId, targetMsgId);
            const target = getRatingTarget(a, from.id);
            if (!target) {
                await bot.answerCallbackQuery(query.id, { text: t('rating.not_allowed'), show_alert: true }).catch(() => {});
                return bot.deleteMessage(chatId, message.message_id).catch(() => {});
            }

            q.upsertRating.run({
                chat_id: targetChatId,
                message_id: targetMsgId,
                rater_id: from.id,
                ratee_id: target.rateeId,
                score
            });
            ratingSessions.set(from.id, {
                chatId: targetChatId,
                msgId: targetMsgId,
                rateeId: target.rateeId,
                role: target.role,
                score,
                promptChatId: chatId,
                promptMsgId: message.message_id,
                startedAt: Date.now()
            });

            await bot.answerCallbackQuery(query.id, { text: t('rating.saved_alert') }).catch(() => {});
            await bot.editMessageText(t('rating.comment_prompt', { max: MAX_RATING_COMMENT_LENGTH }), {
                chat_id: chatId,
                message_id: message.message_id,
                parse_mode: 'HTML',
                reply_markup: { inline_keyboard: [[{ text: t('admin.kb.skip'), callback_data: 'rate_skip', style: 'primary' }]] }
            }).catch(() => {});
            return;
        }

        if (data === 'rate_skip') {
            await bot.answerCallbackQuery(query.id).catch(() => {});
            const session = ratingSessions.get(from.id);
            ratingSessions.delete(from.id);
            if (session) await finishRating(bot, from.id, session, null);
            else await bot.deleteMessage(chatId, message.message_id).catch(() => {});
            return;
        }

        if (data === 'rate_cancel') {
            await bot.answerCallbackQuery(query.id).catch(() => {});
            await bot.deleteMessage(chatId, message.message_id).catch(() => {});
        }
    });
}

/**
 * Takes the optional comment of a rating just given.
 *
 * @param {TelegramBot} bot - Telegram bot instance.
 * @param {Object} msg - Message object.
 * @returns {Promise<boolean>} True if the message was handled.
 */
export async function handleRatingInput(bot, msg) {
    const session = ratingSessions.get(msg.from.id);
    if (!session) return false;
    if (Date.now() - session.startedAt > COMMENT_WINDOW_MS) {
        ratingSessions.delete(msg.from.id);
        return false;
    }

    const comment = msg.text?.trim();
    if (!comment) {
        await bot.sendMessage(msg.chat.id, t('rating.comment_empty'), { parse_mode: 'HTML' });
        return true;
    }
    if (comment.length > MAX_RATING_COMMENT_LENGTH) {
        await bot.sendMessage(msg.chat.id, t('rating.comment_too_long', { max: MAX_RATING_COMMENT_LENGTH }), { parse_mode: 'HTML' });
        return true;
    }

    // Consumed before any await so a quick second message isn't taken as a
    // second comment.
    ratingSessions.delete(msg.from.id);
    q.setRatingComment.run(comment, session.chatId, session.msgId, msg.from.id, session.rateeId);
    await finishRating(bot, msg.from.id, session, comment);
    return true;
}

/**
 * Thanks the rater and tells the rated user about it.
 */
async function finishRating(bot, raterId, session, comment) {
    await bot.editMessageText(t('rating.thanks'), {
        chat_id: session.promptChatId,
        message_id: session.promptMsgId,
        parse_mode: 'HTML'
    }).catch(() => bot.sendMessage(session.promptChatId, t('rating.thanks'), { parse_mode: 'HTML' }).catch(() => {}));

    const a = q.getAuction.get(session.chatId, session.msgId);
    let text = t(session.role === 'buyer' ? 'rating.received_as_buyer' : 'rating.received_as_seller', {
        score: session.score > 0 ? '👍' : '👎',
        link: getAuctionLink(session.chatId, session.msgId),
        title: a?.title || ''
    });
    if (comment) text += '\n\n' + t('rating.comment_line', { comment: escapeHtml(comment) });
    text += '\n\n' + t('rating.your_rating', { summary: formatRatingSummary(session.rateeId) });
    await bot.sendMessage(session.rateeId, text, {
        parse_mode: 'HTML',
        link_preview_options: { is_disabled: true }
    }).catch(err => console.error(`Failed to tell ${session.rateeId} about a rating from ${raterId}:`, err.message));
}

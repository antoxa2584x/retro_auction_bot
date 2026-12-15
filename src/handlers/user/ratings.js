import { q } from '../../services/db.js';
import { t } from '../../services/i18n.js';
import { isAdminUser } from '../../services/bans.js';
import { getRatingTarget, formatRatingSummary, MAX_RATING_COMMENT_LENGTH } from '../../services/ratings.js';
import { escapeHtml, getAuctionLink } from '../../utils/utils.js';
import { makeRateButton } from '../../utils/keyboards.js';
import { endSupportSession } from './support.js';

/**
 * Users who just rated and may add a comment.
 * @type {Map<number, {chatId: number, msgId: number, rateeId: number, role: string, score: number, promptChatId: number, promptMsgId: number, startedAt: number, timer: NodeJS.Timeout}>}
 */
const ratingSessions = new Map();

/**
 * How long the optional comment is waited for. A rater who walks away without
 * tapping Skip must not have their next unrelated message (a support request,
 * say) taken as a comment and sent to the other party.
 */
const COMMENT_WINDOW_MS = 10 * 60 * 1000;

/** How many of the latest comments /rating shows. */
const MY_RATING_COMMENTS_LIMIT = 10;

/**
 * The /my or /won carousel message each open rating prompt was opened from,
 * by prompt message ID, so its "Rate" button can be updated once the rating is
 * given. Lost on restart; the button then just catches up on the next page turn.
 * @type {Map<number, {messageId: number, keyboard: Object}>}
 */
const promptOrigins = new Map();

/**
 * Swaps the "Rate" button of the carousel message the rating came from for the
 * "Rated" one, leaving the rest of its keyboard as it was.
 */
async function refreshRateButton(bot, chatId, origin, a, raterId) {
    const button = makeRateButton(a, raterId);
    if (!button || !origin.keyboard?.inline_keyboard) return;
    const inline_keyboard = origin.keyboard.inline_keyboard.map(row =>
        row.map(b => (b.callback_data === button.callback_data ? button : b)));
    await bot.editMessageReplyMarkup({ inline_keyboard }, { chat_id: chatId, message_id: origin.messageId }).catch(() => {});
}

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
    // The user's own rating and the latest comments left on it.
    bot.onText(/^\/rating$/, async (msg) => {
        if (msg.chat.type !== 'private') return;
        const userId = msg.from.id;
        let text = t('rating.my_header', { summary: formatRatingSummary(userId) });

        const rows = q.getReceivedRatingComments.all(userId, MY_RATING_COMMENTS_LIMIT);
        if (rows.length) {
            const lines = rows.map(r => t(r.rater_id === r.creator_id ? 'rating.my_comment_from_seller' : 'rating.my_comment_from_buyer', {
                score: r.score > 0 ? '👍' : '👎',
                link: getAuctionLink(r.chat_id, r.message_id),
                title: escapeHtml(r.title || ''),
                comment: escapeHtml(r.comment)
            }));
            text += '\n\n' + t('rating.my_comments_header') + '\n\n' + lines.join('\n\n');
        } else {
            text += '\n\n' + t('rating.my_no_comments');
        }

        await bot.sendMessage(msg.chat.id, text, {
            parse_mode: 'HTML',
            link_preview_options: { is_disabled: true }
        });
    });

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
            const existing = q.getRating.get(targetChatId, targetMsgId, from.id, target.rateeId);
            if (existing) {
                return bot.answerCallbackQuery(query.id, {
                    text: t('rating.already_rated', { score: existing.score > 0 ? '👍' : '👎' }),
                    show_alert: true
                }).catch(() => {});
            }
            await bot.answerCallbackQuery(query.id).catch(() => {});

            const text = t(target.role === 'buyer' ? 'rating.prompt_buyer' : 'rating.prompt_seller', {
                link: getAuctionLink(targetChatId, targetMsgId),
                title: a.title
            });

            const prompt = await bot.sendMessage(chatId, text, {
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
            promptOrigins.set(prompt.message_id, {
                messageId: message.message_id,
                keyboard: message.reply_markup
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

            const origin = promptOrigins.get(message.message_id);
            promptOrigins.delete(message.message_id);

            // A second prompt opened before the first was answered must not
            // overwrite the rating already given.
            const { changes } = q.insertRating.run({
                chat_id: targetChatId,
                message_id: targetMsgId,
                rater_id: from.id,
                ratee_id: target.rateeId,
                score
            });
            if (!changes) {
                const existing = q.getRating.get(targetChatId, targetMsgId, from.id, target.rateeId);
                await bot.answerCallbackQuery(query.id, {
                    text: t('rating.already_rated', { score: existing?.score > 0 ? '👍' : '👎' }),
                    show_alert: true
                }).catch(() => {});
                return bot.deleteMessage(chatId, message.message_id).catch(() => {});
            }
            if (origin) await refreshRateButton(bot, chatId, origin, a, from.id);

            // A rating still waiting for its comment is finished without one,
            // or its ratee would never hear of it.
            const previous = takeSession(from.id);
            if (previous) await finishRating(bot, from.id, previous, null);
            // The comment prompt is the newest thing the user opened, so their
            // next text is the comment, not a support message left open earlier.
            endSupportSession(chatId);

            const session = {
                chatId: targetChatId,
                msgId: targetMsgId,
                rateeId: target.rateeId,
                role: target.role,
                score,
                promptChatId: chatId,
                promptMsgId: message.message_id,
                startedAt: Date.now()
            };
            // A rater who walks away without commenting or skipping still gets
            // the rating through to the ratee once the window closes.
            session.timer = setTimeout(() => {
                if (ratingSessions.get(from.id) !== session) return;
                takeSession(from.id);
                finishRating(bot, from.id, session, null).catch(() => {});
            }, COMMENT_WINDOW_MS);
            ratingSessions.set(from.id, session);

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
            const session = takeSession(from.id);
            if (session) await finishRating(bot, from.id, session, null);
            else await bot.deleteMessage(chatId, message.message_id).catch(() => {});
            return;
        }

        if (data === 'rate_cancel') {
            promptOrigins.delete(message.message_id);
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
    // The window's timer finishes the rating; this only covers a message that
    // arrives just before it fires.
    if (Date.now() - session.startedAt > COMMENT_WINDOW_MS) return false;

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
    takeSession(msg.from.id);
    q.setRatingComment.run(comment, session.chatId, session.msgId, msg.from.id, session.rateeId);
    await finishRating(bot, msg.from.id, session, comment);
    return true;
}

/**
 * Removes the user's open comment session, if any, and stops its timer.
 *
 * @param {number} userId
 * @returns {Object|undefined} The session that was open.
 */
function takeSession(userId) {
    const session = ratingSessions.get(userId);
    if (!session) return undefined;
    clearTimeout(session.timer);
    ratingSessions.delete(userId);
    return session;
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

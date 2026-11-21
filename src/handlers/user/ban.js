import { q } from '../../services/db.js';
import { t } from '../../services/i18n.js';
import { isBanned, getBanTarget } from '../../services/bans.js';
import { escapeHtml, getAuctionLink, formatUserLinkById, userHref } from '../../utils/utils.js';
import { makeAdminBanRequestKb } from '../../utils/keyboards.js';

/** @type {Map<number, {role: string, chatId: number, msgId: number, targetId: number, title: string}>} */
const banRequestSessions = new Map();

/** Telegram caps a message at 4096 characters; leave room for the header. */
const MAX_EXPLANATION_LENGTH = 2000;

/**
 * Registers the handlers of the "report winner / report seller" flow.
 *
 * @param {TelegramBot} bot - Telegram bot instance.
 */
export function registerBanRequestHandlers(bot) {
    bot.on('callback_query', async (query) => {
        const { data, message, from } = query;
        const chatId = message.chat.id;

        const reqMatch = data.match(/^ban_req:([wo]):(-?\d+):(\d+)$/);
        if (reqMatch) {
            const role = reqMatch[1] === 'w' ? 'winner' : 'owner';
            const targetChatId = Number(reqMatch[2]);
            const targetMsgId = Number(reqMatch[3]);

            const a = q.getAuction.get(targetChatId, targetMsgId);
            const targetId = getBanTarget(a, from.id, role);
            if (!targetId) {
                return bot.answerCallbackQuery(query.id, { text: t('ban.request_not_allowed'), show_alert: true }).catch(() => {});
            }
            if (isBanned(targetId)) {
                return bot.answerCallbackQuery(query.id, { text: t('ban.already_banned_alert'), show_alert: true }).catch(() => {});
            }
            if (q.getPendingBanRequestFor.get(from.id, targetChatId, targetMsgId)) {
                return bot.answerCallbackQuery(query.id, { text: t('ban.request_duplicate'), show_alert: true }).catch(() => {});
            }

            await bot.answerCallbackQuery(query.id).catch(() => {});
            banRequestSessions.set(from.id, { role, chatId: targetChatId, msgId: targetMsgId, targetId, title: a.title });

            const promptKey = role === 'winner' ? 'ban.request_prompt_winner' : 'ban.request_prompt_owner';
            await bot.sendMessage(chatId, t(promptKey, {
                link: getAuctionLink(targetChatId, targetMsgId),
                title: a.title
            }), {
                parse_mode: 'HTML',
                link_preview_options: { is_disabled: true },
                reply_markup: {
                    inline_keyboard: [[{ text: t('common.cancel'), callback_data: 'ban_req_cancel', style: 'danger' }]]
                }
            });
            return;
        }

        if (data === 'ban_req_cancel') {
            banRequestSessions.delete(from.id);
            await bot.answerCallbackQuery(query.id, { text: t('ban.request_cancelled') }).catch(() => {});
            await bot.deleteMessage(chatId, message.message_id).catch(() => {});
        }
    });
}

/**
 * Takes the explanation of a pending ban request, files the request and sends
 * it to the admins.
 *
 * @param {TelegramBot} bot - Telegram bot instance.
 * @param {Object} msg - Message object.
 * @returns {Promise<boolean>} True if the message was handled.
 */
export async function handleBanRequestInput(bot, msg) {
    const session = banRequestSessions.get(msg.from.id);
    if (!session) return false;

    const chatId = msg.chat.id;
    const explanation = msg.text?.trim();
    if (!explanation) {
        await bot.sendMessage(chatId, t('ban.request_empty'), { parse_mode: 'HTML' });
        return true;
    }
    if (explanation.length > MAX_EXPLANATION_LENGTH) {
        await bot.sendMessage(chatId, t('ban.request_too_long', { max: MAX_EXPLANATION_LENGTH }), { parse_mode: 'HTML' });
        return true;
    }

    // Consume the session before any await so a quick second message can't
    // file the same request twice.
    banRequestSessions.delete(msg.from.id);

    // The lot or its parties may have changed while the user was typing.
    const a = q.getAuction.get(session.chatId, session.msgId);
    if (getBanTarget(a, msg.from.id, session.role) !== session.targetId) {
        await bot.sendMessage(chatId, t('ban.request_not_allowed'), { parse_mode: 'HTML' });
        return true;
    }
    if (q.getPendingBanRequestFor.get(msg.from.id, session.chatId, session.msgId)) {
        await bot.sendMessage(chatId, t('ban.request_duplicate'), { parse_mode: 'HTML' });
        return true;
    }

    const from = msg.from;
    const requesterName = from.first_name + (from.last_name ? ' ' + from.last_name : '');
    const res = q.insertBanRequest.run({
        requester_id: from.id,
        requester_name: requesterName,
        target_id: session.targetId,
        target_role: session.role,
        chat_id: session.chatId,
        message_id: session.msgId,
        title: session.title,
        explanation
    });

    await bot.sendMessage(chatId, t('ban.request_sent'), { parse_mode: 'HTML' });

    const request = q.getBanRequest.get(res.lastInsertRowid);
    const adminText = formatBanRequest(request, from.username);
    const kb = makeAdminBanRequestKb(request.id);
    const admins = q.getAllAdmins.all();
    await Promise.allSettled(admins.map(admin =>
        bot.sendMessage(admin.user_id, adminText, {
            parse_mode: 'HTML',
            reply_markup: kb,
            link_preview_options: { is_disabled: true }
        }).catch(e => console.error(`Failed to notify admin ${admin.user_id} about ban request ${request.id}:`, e.message))
    ));
    return true;
}

/**
 * Renders a ban request for admins.
 *
 * @param {Object} r - ban_requests row.
 * @param {string} [requesterUsername] - Fresh @username of the requester, when known.
 * @returns {string} HTML text.
 */
export function formatBanRequest(r, requesterUsername) {
    const requesterRole = r.target_role === 'winner' ? t('ban.role_owner') : t('ban.role_winner');
    const targetRole = r.target_role === 'winner' ? t('ban.role_winner') : t('ban.role_owner');
    return t('ban.admin_new_request', {
        requester: `<a href="${userHref(r.requester_id, requesterUsername)}">${escapeHtml(r.requester_name || String(r.requester_id))}</a>`,
        requester_role: requesterRole,
        target: formatUserLinkById(r.target_id),
        target_role: targetRole,
        target_id: r.target_id,
        link: getAuctionLink(r.chat_id, r.message_id),
        title: r.title,
        explanation: escapeHtml(r.explanation)
    });
}

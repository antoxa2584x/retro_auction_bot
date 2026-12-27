import { q } from '../../services/db.js';
import { t } from '../../services/i18n.js';
import { TZ } from '../../config/env.js';
import { formatInTimeZone } from 'date-fns-tz';
import { banUser, unbanUser, isAdminUser } from '../../services/bans.js';
import { decodeEntities, escapeHtml, formatUserLinkById, getAuctionLink, safeEditMessage } from '../../utils/utils.js';
import {
    makeAdminBansKb,
    makeAdminBannedViewKb,
    makeAdminBanRequestsKb,
    makeAdminBanRequestKb,
    makeAdminBanConfirmKb,
    BAN_LIST_PAGE_SIZE
} from '../../utils/keyboards.js';
import { formatBanRequest } from '../user/ban.js';
import { sendAdminAuctionView, showAdminList } from './manage.js';

/** Admins currently typing the ID of a user to ban. */
export const banAddSessions = new Set();

/**
 * Admins who pressed "Decline" on a ban request and may type a reason. Keyed by
 * admin ID; holds the request and the prompt message to edit with the outcome.
 * @type {Map<number, {id: number, chatId: number, messageId: number}>}
 */
export const banDeclineSessions = new Map();

/** Keeps the reason readable in one Telegram message along with the header. */
const MAX_DECLINE_REASON_LENGTH = 1000;

const backToRequestsKb = () => ({ inline_keyboard: [[{ text: t('common.back'), callback_data: 'adm_ban_reqs', style: 'primary' }]] });

/**
 * Approves or declines a ban request, notifies the requester and edits the
 * admin's message into the outcome.
 *
 * @param {TelegramBot} bot
 * @param {Object} r - ban_requests row.
 * @param {Object} opts
 * @param {boolean} opts.approve
 * @param {number} opts.adminId - Admin settling the request.
 * @param {number} opts.chatId - Chat of the admin message to edit.
 * @param {number} opts.messageId - Admin message to edit.
 * @param {string|null} [opts.reason] - Decline reason shown to the requester.
 * @returns {Promise<boolean>} False if another admin settled it first.
 */
async function settleRequest(bot, r, { approve, adminId, chatId, messageId, reason = null }) {
    if (q.settleBanRequest.run(approve ? 'approved' : 'declined', adminId, approve ? null : reason, r.id).changes === 0) {
        await safeEditMessage(bot, chatId, messageId, t('ban.request_already_handled'), {
            parse_mode: 'HTML',
            reply_markup: backToRequestsKb()
        }).catch(() => {});
        return false;
    }

    const link = getAuctionLink(r.chat_id, r.message_id);
    const target = formatUserLinkById(r.target_id);
    let adminText;
    let userText;
    if (approve) {
        await banUser(bot, r.target_id, { reason: r.explanation, bannedBy: adminId });
        adminText = t('ban.request_approved_admin', { target });
        userText = t('ban.request_approved_user', { link, title: r.title });
    } else {
        adminText = t('ban.request_declined_admin', { target });
        userText = t('ban.request_declined_user', { link, title: r.title });
        if (reason) {
            const reasonLine = '\n\n' + t('ban.reason_line', { reason: escapeHtml(reason) });
            adminText += reasonLine;
            userText += reasonLine;
        }
    }

    await bot.sendMessage(r.requester_id, userText, {
        parse_mode: 'HTML',
        link_preview_options: { is_disabled: true }
    }).catch(() => {});
    await safeEditMessage(bot, chatId, messageId, adminText, {
        parse_mode: 'HTML',
        reply_markup: backToRequestsKb(),
        link_preview_options: { is_disabled: true }
    }).catch(() => {});
    return true;
}

/**
 * Renders the ban list page in place of the current admin message.
 *
 * @param {TelegramBot} bot
 * @param {Object} message - The message the callback came from.
 * @param {number} page - Zero-based page index.
 */
async function showBanList(bot, message, page = 0) {
    const totalCount = q.countBans.get().count;
    const totalPages = Math.max(1, Math.ceil(totalCount / BAN_LIST_PAGE_SIZE));
    // An unban can empty the last page; fall back to the one before it.
    const safePage = Math.min(Math.max(page, 0), totalPages - 1);
    const bans = q.getBansPaginated.all(BAN_LIST_PAGE_SIZE, safePage * BAN_LIST_PAGE_SIZE);
    const requestCount = q.countPendingBanRequests.get().count;

    let text = t('ban.list_header', { count: totalCount });
    if (totalCount === 0) text += '\n\n' + t('ban.no_banned');
    await showAdminList(bot, message, text, makeAdminBansKb(bans, safePage, totalCount, requestCount));
}

/**
 * Parses the role/chat/message triple of the auction-card ban callbacks.
 *
 * @param {string[]} m - Regex match: [_, role, chatId, msgId].
 * @returns {{role: string, chatId: number, msgId: number, a: Object|undefined, userId: number|null}}
 */
function resolveParty(m) {
    const role = m[1];
    const chatId = Number(m[2]);
    const msgId = Number(m[3]);
    const a = q.getAuction.get(chatId, msgId);
    const userId = a ? (role === 'w' ? a.leader_id : a.creator_id) : null;
    return { role, chatId, msgId, a, userId };
}

/**
 * Registers the ban list, the ban request queue and the ban buttons of the
 * admin auction card.
 *
 * @param {TelegramBot} bot - Telegram bot instance.
 */
export function registerBanHandlers(bot) {
    bot.on('callback_query', async (query) => {
        const { data, message, from } = query;
        const chatId = message.chat.id;
        const messageId = message.message_id;

        if (!data.startsWith('adm_ban') && !data.startsWith('adm_unban')) return;
        if (!isAdminUser(from.id)) {
            return bot.answerCallbackQuery(query.id, { text: t('admin.insufficient_permissions'), show_alert: true }).catch(() => {});
        }
        // Any other ban button leaves the decline-reason prompt.
        banDeclineSessions.delete(from.id);

        const listMatch = data.match(/^adm_bans(?::(\d+))?$/);
        if (listMatch) {
            bot.answerCallbackQuery(query.id).catch(() => {});
            banAddSessions.delete(from.id);
            await showBanList(bot, message, Number(listMatch[1] || 0));
            return;
        }

        const viewMatch = data.match(/^adm_banned_view:(\d+):(\d+)$/);
        if (viewMatch) {
            const userId = Number(viewMatch[1]);
            const page = Number(viewMatch[2]);
            const b = q.getBan.get(userId);
            if (!b) {
                await bot.answerCallbackQuery(query.id, { text: t('ban.not_banned_alert'), show_alert: true }).catch(() => {});
                return showBanList(bot, message, page);
            }
            bot.answerCallbackQuery(query.id).catch(() => {});

            const text = t('ban.banned_view', {
                user: formatUserLinkById(userId, { name: b.user_name }),
                user_id: userId,
                // SQLite's CURRENT_TIMESTAMP is UTC without a zone marker.
                date: b.created_at ? formatInTimeZone(new Date(b.created_at.replace(' ', 'T') + 'Z'), TZ, 'dd.MM.yyyy HH:mm') : '—',
                by: b.banned_by ? formatUserLinkById(b.banned_by) : '—',
                reason: b.reason ? escapeHtml(b.reason) : t('ban.no_reason')
            });
            await showAdminList(bot, message, text, makeAdminBannedViewKb(userId, page));
            return;
        }

        const unbanMatch = data.match(/^adm_unban:(\d+):(\d+)$/);
        if (unbanMatch) {
            const userId = Number(unbanMatch[1]);
            const done = await unbanUser(bot, userId);
            await bot.answerCallbackQuery(query.id, { text: t(done ? 'ban.unbanned_alert' : 'ban.not_banned_alert') }).catch(() => {});
            await showBanList(bot, message, Number(unbanMatch[2]));
            return;
        }

        if (data === 'adm_ban_add') {
            bot.answerCallbackQuery(query.id).catch(() => {});
            banAddSessions.add(from.id);
            await showAdminList(bot, message, t('ban.add_prompt'), {
                inline_keyboard: [[{ text: t('common.cancel'), callback_data: 'adm_bans', style: 'danger' }]]
            });
            return;
        }

        if (data === 'adm_ban_reqs') {
            bot.answerCallbackQuery(query.id).catch(() => {});
            const requests = q.getPendingBanRequests.all();
            const text = requests.length > 0 ? t('ban.requests_header') : t('ban.no_requests');
            await showAdminList(bot, message, text, makeAdminBanRequestsKb(requests));
            return;
        }

        const rqViewMatch = data.match(/^adm_banrq_view:(\d+)$/);
        if (rqViewMatch) {
            const r = q.getBanRequest.get(Number(rqViewMatch[1]));
            if (!r || r.status !== 'pending') {
                return bot.answerCallbackQuery(query.id, { text: t('ban.request_already_handled'), show_alert: true }).catch(() => {});
            }
            bot.answerCallbackQuery(query.id).catch(() => {});
            await showAdminList(bot, message, formatBanRequest(r), makeAdminBanRequestKb(r.id, true));
            return;
        }

        // "Decline": ask for an optional reason before settling.
        const rqDeclineMatch = data.match(/^adm_banrq_no:(\d+)$/);
        if (rqDeclineMatch) {
            const r = q.getBanRequest.get(Number(rqDeclineMatch[1]));
            if (!r || r.status !== 'pending') {
                return bot.answerCallbackQuery(query.id, { text: t('ban.request_already_handled'), show_alert: true }).catch(() => {});
            }
            bot.answerCallbackQuery(query.id).catch(() => {});
            banDeclineSessions.set(from.id, { id: r.id, chatId, messageId });
            const prompt = await showAdminList(bot, message, t('ban.decline_prompt', { target: formatUserLinkById(r.target_id) }), {
                inline_keyboard: [
                    [{ text: t('ban.kb.decline_no_reason'), callback_data: `adm_banrq_nox:${r.id}`, style: 'danger' }],
                    [{ text: t('common.back'), callback_data: `adm_banrq_view:${r.id}`, style: 'primary' }]
                ]
            });
            // The prompt replaces the card when it couldn't be edited in place.
            if (prompt?.message_id && banDeclineSessions.get(from.id)?.id === r.id) {
                banDeclineSessions.set(from.id, { id: r.id, chatId, messageId: prompt.message_id });
            }
            return;
        }

        const rqSettleMatch = data.match(/^adm_banrq_(ok|nox):(\d+)$/);
        if (rqSettleMatch) {
            const approve = rqSettleMatch[1] === 'ok';
            const r = q.getBanRequest.get(Number(rqSettleMatch[2]));

            if (!r) {
                return bot.answerCallbackQuery(query.id, { text: t('ban.request_already_handled'), show_alert: true }).catch(() => {});
            }
            // Admins can't be banned; the request can still be declined.
            if (approve && isAdminUser(r.target_id)) {
                return bot.answerCallbackQuery(query.id, { text: t('ban.cannot_ban_admin'), show_alert: true }).catch(() => {});
            }

            const settled = await settleRequest(bot, r, { approve, adminId: from.id, chatId, messageId });
            await bot.answerCallbackQuery(query.id, settled ? {} : { text: t('ban.request_already_handled'), show_alert: true }).catch(() => {});
            return;
        }

        // Ban buttons on the admin auction card: ask first, then ban.
        const askMatch = data.match(/^adm_ban_ask:([wo]):(-?\d+):(\d+)$/);
        if (askMatch) {
            const { role, chatId: targetChatId, msgId: targetMsgId, a, userId } = resolveParty(askMatch);
            if (!a || !userId) {
                return bot.answerCallbackQuery(query.id, { text: t('bid.not_found'), show_alert: true }).catch(() => {});
            }
            if (isAdminUser(userId)) {
                return bot.answerCallbackQuery(query.id, { text: t('ban.cannot_ban_admin'), show_alert: true }).catch(() => {});
            }
            bot.answerCallbackQuery(query.id).catch(() => {});

            const text = t('ban.confirm_ban', {
                role: role === 'w' ? t('ban.role_winner_acc') : t('ban.role_owner_acc'),
                user: formatUserLinkById(userId),
                link: getAuctionLink(targetChatId, targetMsgId),
                title: a.title
            });
            await showAdminList(bot, message, text, makeAdminBanConfirmKb(role, targetChatId, targetMsgId));
            return;
        }

        const doMatch = data.match(/^adm_ban_do:([wo]):(-?\d+):(\d+)$/);
        if (doMatch) {
            const { chatId: targetChatId, msgId: targetMsgId, a, userId } = resolveParty(doMatch);
            if (!a || !userId) {
                return bot.answerCallbackQuery(query.id, { text: t('bid.not_found'), show_alert: true }).catch(() => {});
            }
            if (isAdminUser(userId)) {
                return bot.answerCallbackQuery(query.id, { text: t('ban.cannot_ban_admin'), show_alert: true }).catch(() => {});
            }

            // The reason is kept as plain text and escaped wherever it is shown.
            const done = await banUser(bot, userId, { reason: t('ban.card_reason', { title: decodeEntities(a.title || '') }), bannedBy: from.id });
            await bot.answerCallbackQuery(query.id, { text: t(done ? 'ban.banned_alert' : 'ban.already_banned_alert') }).catch(() => {});
            await sendAdminAuctionView(bot, chatId, messageId, targetChatId, targetMsgId);
            return;
        }

        const unbanPartyMatch = data.match(/^adm_unban_party:([wo]):(-?\d+):(\d+)$/);
        if (unbanPartyMatch) {
            const { chatId: targetChatId, msgId: targetMsgId, a, userId } = resolveParty(unbanPartyMatch);
            if (!a || !userId) {
                return bot.answerCallbackQuery(query.id, { text: t('bid.not_found'), show_alert: true }).catch(() => {});
            }

            const done = await unbanUser(bot, userId);
            await bot.answerCallbackQuery(query.id, { text: t(done ? 'ban.unbanned_alert' : 'ban.not_banned_alert') }).catch(() => {});
            await sendAdminAuctionView(bot, chatId, messageId, targetChatId, targetMsgId);
        }
    });
}

/**
 * Takes the "user ID [reason]" an admin typed after pressing "Ban by ID".
 *
 * @param {TelegramBot} bot - Telegram bot instance.
 * @param {Object} msg - Message object.
 * @returns {Promise<boolean>} True if the message was handled.
 */
export async function handleAdminBanInput(bot, msg) {
    if (banDeclineSessions.has(msg.from.id)) return handleDeclineReasonInput(bot, msg);
    if (!banAddSessions.has(msg.from.id)) return false;

    const chatId = msg.chat.id;
    const match = msg.text?.trim().match(/^(\d+)(?:\s+([\s\S]+))?$/);
    if (!match) {
        await bot.sendMessage(chatId, t('ban.add_invalid'), { parse_mode: 'HTML' });
        return true;
    }

    const userId = Number(match[1]);
    if (isAdminUser(userId)) {
        await bot.sendMessage(chatId, t('ban.cannot_ban_admin'), { parse_mode: 'HTML' });
        return true;
    }

    banAddSessions.delete(msg.from.id);
    const done = await banUser(bot, userId, { reason: match[2]?.trim() || null, bannedBy: msg.from.id });
    const text = done
        ? t('ban.banned_success', { user: formatUserLinkById(userId) })
        : t('ban.already_banned_alert');
    await bot.sendMessage(chatId, text, {
        parse_mode: 'HTML',
        reply_markup: { inline_keyboard: [[{ text: t('ban.kb.panel'), callback_data: 'adm_bans', style: 'primary' }]] }
    });
    return true;
}

/**
 * Takes the reason an admin typed after pressing "Decline" on a ban request
 * and declines it.
 *
 * @param {TelegramBot} bot - Telegram bot instance.
 * @param {Object} msg - Message object.
 * @returns {Promise<boolean>} True (the message was handled).
 */
async function handleDeclineReasonInput(bot, msg) {
    const session = banDeclineSessions.get(msg.from.id);
    const reason = msg.text?.trim();
    if (!reason) {
        await bot.sendMessage(msg.chat.id, t('ban.decline_reason_empty'), { parse_mode: 'HTML' });
        return true;
    }
    if (reason.length > MAX_DECLINE_REASON_LENGTH) {
        await bot.sendMessage(msg.chat.id, t('ban.request_too_long', { max: MAX_DECLINE_REASON_LENGTH }), { parse_mode: 'HTML' });
        return true;
    }

    banDeclineSessions.delete(msg.from.id);
    const r = q.getBanRequest.get(session.id);
    const settled = r && await settleRequest(bot, r, {
        approve: false,
        adminId: msg.from.id,
        chatId: session.chatId,
        messageId: session.messageId,
        reason
    });
    if (!settled) await bot.sendMessage(msg.chat.id, t('ban.request_already_handled'), { parse_mode: 'HTML' });
    return true;
}

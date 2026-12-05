import { q } from '../../services/db.js';
import { t } from '../../services/i18n.js';
import { TZ } from '../../config/env.js';
import { formatInTimeZone } from 'date-fns-tz';
import { banUser, unbanUser, isAdminUser } from '../../services/bans.js';
import { escapeHtml, formatUserLinkById, getAuctionLink, safeEditMessage } from '../../utils/utils.js';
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

        const rqSettleMatch = data.match(/^adm_banrq_(ok|no):(\d+)$/);
        if (rqSettleMatch) {
            const approve = rqSettleMatch[1] === 'ok';
            const id = Number(rqSettleMatch[2]);
            const r = q.getBanRequest.get(id);
            const backKb = { inline_keyboard: [[{ text: t('common.back'), callback_data: 'adm_ban_reqs', style: 'primary' }]] };

            if (!r) {
                return bot.answerCallbackQuery(query.id, { text: t('ban.request_already_handled'), show_alert: true }).catch(() => {});
            }
            // Admins can't be banned; the request can still be declined.
            if (approve && isAdminUser(r.target_id)) {
                return bot.answerCallbackQuery(query.id, { text: t('ban.cannot_ban_admin'), show_alert: true }).catch(() => {});
            }
            if (q.settleBanRequest.run(approve ? 'approved' : 'declined', from.id, id).changes === 0) {
                await bot.answerCallbackQuery(query.id, { text: t('ban.request_already_handled'), show_alert: true }).catch(() => {});
                await safeEditMessage(bot, chatId, messageId, t('ban.request_already_handled'), {
                    parse_mode: 'HTML',
                    reply_markup: backKb
                }).catch(() => {});
                return;
            }

            bot.answerCallbackQuery(query.id).catch(() => {});

            const link = getAuctionLink(r.chat_id, r.message_id);
            const target = formatUserLinkById(r.target_id);
            let adminText;
            if (approve) {
                await banUser(bot, r.target_id, { reason: r.explanation, bannedBy: from.id });
                adminText = t('ban.request_approved_admin', { target });
                await bot.sendMessage(r.requester_id, t('ban.request_approved_user', { link, title: r.title }), {
                    parse_mode: 'HTML',
                    link_preview_options: { is_disabled: true }
                }).catch(() => {});
            } else {
                adminText = t('ban.request_declined_admin', { target });
                await bot.sendMessage(r.requester_id, t('ban.request_declined_user', { link, title: r.title }), {
                    parse_mode: 'HTML',
                    link_preview_options: { is_disabled: true }
                }).catch(() => {});
            }

            await safeEditMessage(bot, chatId, messageId, adminText, {
                parse_mode: 'HTML',
                reply_markup: backKb,
                link_preview_options: { is_disabled: true }
            }).catch(() => {});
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

            const done = await banUser(bot, userId, { reason: t('ban.card_reason', { title: a.title }), bannedBy: from.id });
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

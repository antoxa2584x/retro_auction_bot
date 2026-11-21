import { q } from './db.js';
import { t } from './i18n.js';
import { escapeHtml } from '../utils/utils.js';

/**
 * Whether a user is barred from bidding and from submitting auctions.
 *
 * @param {number} userId
 * @returns {boolean}
 */
export function isBanned(userId) {
    return !!q.getBan.get(userId);
}

/**
 * Whether a user is a verified admin. Admins can't be banned: they run the
 * channel, and a ban would lock them out of nothing that matters anyway.
 *
 * @param {number} userId
 * @returns {boolean}
 */
export function isAdminUser(userId) {
    const admin = q.getAdmin.get(userId);
    return !!admin && admin.otp_code === null;
}

/**
 * Who the user may ask to ban over this auction, if anyone. A seller can report
 * the winner of their finished lot and the winner can report its seller. Lots
 * posted by an admin (or typed straight into the channel) have no seller to
 * report, and admins can't be banned at all.
 *
 * @param {Object} a - Auction row.
 * @param {number} userId - User asking.
 * @param {'winner'|'owner'} role - Whom they want banned.
 * @returns {number|null} The target's user ID, or null when not allowed.
 */
export function getBanTarget(a, userId, role) {
    if (!a || a.status !== 'finished' || !a.leader_id || !a.creator_id) return null;
    if (a.leader_id === a.creator_id) return null;

    let targetId = null;
    if (role === 'winner' && a.creator_id === userId) targetId = a.leader_id;
    if (role === 'owner' && a.leader_id === userId) targetId = a.creator_id;
    if (!targetId || isAdminUser(targetId)) return null;
    return targetId;
}

/**
 * Bans a user and tells them about it.
 *
 * @param {TelegramBot} bot
 * @param {number} userId - User to ban.
 * @param {{reason?: string|null, bannedBy?: number|null}} [opts]
 * @returns {Promise<boolean>} false when the user was already banned.
 */
export async function banUser(bot, userId, { reason = null, bannedBy = null } = {}) {
    const name = q.getUserFromAnywhere.get(userId, userId, userId, userId)?.name || null;
    if (q.insertBan.run(userId, name, reason, bannedBy).changes === 0) return false;

    let text = t('ban.you_were_banned');
    if (reason) text += '\n\n' + t('ban.reason_line', { reason: escapeHtml(reason) });
    await bot.sendMessage(userId, text, { parse_mode: 'HTML' }).catch(() => {});
    return true;
}

/**
 * Lifts a user's ban and tells them about it.
 *
 * @param {TelegramBot} bot
 * @param {number} userId
 * @returns {Promise<boolean>} false when the user wasn't banned.
 */
export async function unbanUser(bot, userId) {
    if (q.deleteBan.run(userId).changes === 0) return false;
    await bot.sendMessage(userId, t('ban.you_were_unbanned'), { parse_mode: 'HTML' }).catch(() => {});
    return true;
}

/**
 * Buyer and seller ratings: after a finished lot the winner rates the seller and
 * the seller rates the winner, 👍 or 👎 with an optional comment.
 */
import { q } from './db.js';
import { t } from './i18n.js';
import { escapeHtml } from '../utils/utils.js';

/** Longest comment kept with a rating. */
export const MAX_RATING_COMMENT_LENGTH = 300;

/**
 * Whom the user may rate over this lot, if anyone: the seller rates the winner
 * and the winner rates the seller. Lots typed straight into the channel have no
 * known seller and can't be rated.
 *
 * @param {Object} a - Auction row.
 * @param {number} userId - User wanting to rate.
 * @returns {{rateeId: number, role: 'buyer'|'seller'}|null} The ratee and their
 *   role on the lot, or null when the user can't rate.
 */
export function getRatingTarget(a, userId) {
    if (!a || a.status !== 'finished' || !a.leader_id || !a.creator_id) return null;
    if (a.leader_id === a.creator_id) return null;
    if (userId === a.creator_id) return { rateeId: a.leader_id, role: 'buyer' };
    if (userId === a.leader_id) return { rateeId: a.creator_id, role: 'seller' };
    return null;
}

/**
 * A user's rating as a short line, e.g. "👍 12 · 👎 1", or "no ratings yet".
 *
 * @param {number} userId
 * @returns {string}
 */
export function formatRatingSummary(userId) {
    const { up, down } = q.getRatingSummary.get(userId);
    if (!up && !down) return t('rating.none');
    return t('rating.summary', { up, down });
}

/**
 * The user's latest rating comments, one per line, for admins weighing up a
 * seller. Empty string when there are none.
 *
 * @param {number} userId
 * @param {number} [limit=3]
 * @returns {string}
 */
export function formatRecentComments(userId, limit = 3) {
    const rows = q.getRecentRatingComments.all(userId, limit);
    return rows.map(r => `${r.score > 0 ? '👍' : '👎'} <i>${escapeHtml(r.comment)}</i>`).join('\n');
}

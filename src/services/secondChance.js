/**
 * Second-chance offers: when the winner of a finished lot doesn't follow
 * through, the seller or an admin offers the lot to the next-highest bidder at
 * that bidder's own best bid. The bidder has a day to accept; accepting makes
 * them the lot's winner.
 */
import { db, q } from './db.js';
import { isAdminUser, isBanned } from './bans.js';

/** How long the runner-up has to answer. */
export const OFFER_TTL_MS = 24 * 60 * 60 * 1000;

/**
 * Parses SQLite's CURRENT_TIMESTAMP ("YYYY-MM-DD HH:MM:SS", UTC).
 */
function parseSqliteUtc(value) {
    return new Date(String(value).replace(' ', 'T') + 'Z');
}

/**
 * Whether a pending offer has run out of time.
 *
 * @param {Object} offer - second_chance_offers row.
 * @param {Date} [now]
 * @returns {boolean}
 */
export function isOfferExpired(offer, now = new Date()) {
    return now.getTime() - parseSqliteUtc(offer.created_at).getTime() > OFFER_TTL_MS;
}

/**
 * Whether the user may offer this lot to its runner-up: an admin, or the user
 * who posted it, once it has finished with a winner.
 *
 * @param {Object} a - Auction row.
 * @param {number} userId
 * @returns {boolean}
 */
export function canOfferSecondChance(a, userId) {
    if (!a || a.status !== 'finished' || !a.leader_id) return false;
    return isAdminUser(userId) || (!!a.creator_id && a.creator_id === userId);
}

/**
 * The lot's open offer, expiring it first when its time is up.
 *
 * @param {number} chatId
 * @param {number} messageId
 * @returns {{pending: ?Object, expired: ?Object}} The offer still open, and the
 *   one that just expired (whose sender should hear about it), if any.
 */
export function getOpenOffer(chatId, messageId) {
    const offer = q.getPendingOfferFor.get(chatId, messageId);
    if (!offer) return { pending: null, expired: null };
    if (!isOfferExpired(offer)) return { pending: offer, expired: null };
    const settled = q.settleOffer.run('expired', offer.id).changes === 1;
    return { pending: null, expired: settled ? offer : null };
}

/**
 * The next bidder the lot can go to: the highest best bid from someone who
 * isn't the current winner, the seller, banned, or already offered (or taken
 * from) this lot.
 *
 * @param {Object} a - Auction row.
 * @returns {{user_id: number, amount: number, username: ?string, first_name: ?string, last_name: ?string}|null}
 */
export function findRunnerUp(a) {
    const excluded = new Set(
        q.getOfferParties.all({ chat_id: a.chat_id, message_id: a.message_id }).map(r => r.user_id)
    );
    excluded.add(a.leader_id);
    if (a.creator_id) excluded.add(a.creator_id);

    for (const bidder of q.getBestBidsByUser.all(a.chat_id, a.message_id)) {
        if (excluded.has(bidder.user_id) || isBanned(bidder.user_id)) continue;
        return bidder;
    }
    return null;
}

/**
 * Cheap check for whether the lot has any bidder besides its winner and seller,
 * to decide whether to offer the second-chance button at all.
 *
 * @param {Object} a - Auction row.
 * @returns {boolean}
 */
export function hasOtherBidder(a) {
    return !!q.hasOtherBidder.get({
        chat_id: a.chat_id,
        message_id: a.message_id,
        leader_id: a.leader_id,
        creator_id: a.creator_id ?? null
    });
}

/**
 * Records an offer, unless another one is already open for the lot.
 *
 * @returns {{ok: true, id: number}|{ok: false, reason: 'pending'|'changed'}}
 */
export const createOffer = db.transaction(({ a, runnerUp, offeredBy }) => {
    const fresh = q.getAuction.get(a.chat_id, a.message_id);
    if (!fresh || fresh.status !== 'finished' || fresh.leader_id !== a.leader_id) {
        return { ok: false, reason: 'changed' };
    }
    const open = q.getPendingOfferFor.get(a.chat_id, a.message_id);
    if (open && !isOfferExpired(open)) return { ok: false, reason: 'pending' };
    if (open) q.settleOffer.run('expired', open.id);

    const res = q.insertOffer.run({
        chat_id: a.chat_id,
        message_id: a.message_id,
        previous_winner_id: a.leader_id,
        offered_to: runnerUp.user_id,
        amount: runnerUp.amount,
        offered_by: offeredBy
    });
    return { ok: true, id: Number(res.lastInsertRowid) };
});

/**
 * Accepts an offer and hands the lot to the runner-up.
 *
 * @returns {{ok: true, offer: Object, auction: Object}|{ok: false, reason: 'gone'|'settled'|'expired'|'changed'|'banned'}}
 */
export const acceptOffer = db.transaction((offerId, userId) => {
    const offer = q.getOffer.get(offerId);
    if (!offer || offer.offered_to !== userId) return { ok: false, reason: 'gone' };
    if (offer.status !== 'pending') return { ok: false, reason: 'settled', offer };
    if (isOfferExpired(offer)) {
        q.settleOffer.run('expired', offer.id);
        return { ok: false, reason: 'expired', offer };
    }
    if (isBanned(userId)) return { ok: false, reason: 'banned', offer };

    const participant = q.getBestBidsByUser.all(offer.chat_id, offer.message_id)
        .find(b => b.user_id === userId);
    const leaderName = participant?.first_name
        ? participant.first_name + (participant.last_name ? ` ${participant.last_name}` : '')
        : (participant?.username ? '@' + participant.username : `ID ${userId}`);

    const moved = q.transferWinner.run({
        chat_id: offer.chat_id,
        message_id: offer.message_id,
        leader_id: userId,
        leader_name: leaderName,
        price: offer.amount,
        previous_winner_id: offer.previous_winner_id
    }).changes === 1;
    if (!moved) {
        // The lot was restarted, or already went to someone else.
        q.settleOffer.run('expired', offer.id);
        return { ok: false, reason: 'changed', offer };
    }

    q.settleOffer.run('accepted', offer.id);
    return { ok: true, offer, auction: q.getAuction.get(offer.chat_id, offer.message_id) };
});

/**
 * Declines an offer.
 *
 * @returns {{ok: boolean, offer: ?Object}}
 */
export function declineOffer(offerId, userId) {
    const offer = q.getOffer.get(offerId);
    if (!offer || offer.offered_to !== userId) return { ok: false, offer: null };
    return { ok: q.settleOffer.run('declined', offer.id).changes === 1, offer };
}

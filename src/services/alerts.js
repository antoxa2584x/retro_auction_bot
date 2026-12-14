/**
 * New-lot alerts: users follow categories and title keywords, and are told when
 * a matching lot goes up.
 */
import { q } from './db.js';
import { t, getCurrency } from './i18n.js';
import { deliver } from './prefs.js';
import { isBanned } from './bans.js';
import { decodeEntities } from '../utils/html.js';
import { getAuctionLink, escapeHtml } from '../utils/utils.js';
import { BOT_USERNAME } from '../config/env.js';

/** Keywords a user may follow. */
export const MAX_KEYWORDS = 10;

/** Shortest and longest keyword accepted. */
export const KEYWORD_MIN_LENGTH = 2;
export const KEYWORD_MAX_LENGTH = 30;

/**
 * Cleans a keyword the user typed: lower-cased, inner whitespace collapsed,
 * angle brackets removed (it is shown back in HTML messages).
 *
 * @param {string} raw
 * @returns {string}
 */
export function normalizeKeyword(raw) {
    return String(raw || '').replace(/[<>]/g, '').replace(/\s+/g, ' ').trim().toLocaleLowerCase();
}

/**
 * Users to alert about a lot, with the reason each one matched: the category
 * first, else the first of their keywords found in the title.
 *
 * @param {{title: string, category: ?string, creator_id: ?number}} auction
 * @returns {Map<number, {category?: string, keyword?: string}>}
 */
export function findAlertRecipients(auction) {
    const recipients = new Map();
    if (auction.category) {
        for (const { user_id } of q.getCategorySubscribers.all(auction.category)) {
            recipients.set(user_id, { category: auction.category });
        }
    }

    // Titles are stored HTML-escaped ("Tom &amp; Jerry"); match what people see.
    const title = decodeEntities(String(auction.title || '')).toLocaleLowerCase();
    for (const { user_id, keyword } of q.getAllAlertKeywords.all()) {
        if (recipients.has(user_id)) continue;
        if (title.includes(keyword)) recipients.set(user_id, { keyword });
    }

    // The seller already knows about their own lot, and a banned user can't bid on it.
    if (auction.creator_id) recipients.delete(auction.creator_id);
    for (const userId of recipients.keys()) {
        if (isBanned(userId)) recipients.delete(userId);
    }
    return recipients;
}

/**
 * Tells everyone following the lot's category or a keyword in its title that
 * it is up for bidding. Call once the post has its keyboard, so the bid link
 * in the alert works. Never throws: an alert failing must not fail a post.
 *
 * @param {TelegramBot} bot
 * @param {number} chatId - Channel of the post.
 * @param {number} messageId - The post.
 */
export async function notifyNewAuction(bot, chatId, messageId) {
    try {
        const a = q.getAuction.get(chatId, messageId);
        if (!a || a.status !== 'active') return;

        const recipients = findAlertRecipients(a);
        if (recipients.size === 0) return;

        const link = getAuctionLink(chatId, messageId);
        const bidUrl = `https://t.me/${BOT_USERNAME || 'bot'}?start=bid_${Math.abs(chatId)}_${messageId}`;
        const replyMarkup = {
            inline_keyboard: [[
                { text: t('alerts.kb.open_lot'), url: link },
                { text: t('alerts.kb.bid', { price: a.current_price, cur: getCurrency() }), url: bidUrl, style: 'success' }
            ]]
        };

        const entries = [...recipients.entries()];
        // Bounded-concurrency chunks, as for the 30-minute reminder.
        const CHUNK = 25;
        for (let i = 0; i < entries.length; i += CHUNK) {
            await Promise.allSettled(entries.slice(i, i + CHUNK).map(([userId, match]) => {
                const reason = match.category
                    ? t('alerts.reason_category', { category: escapeHtml(match.category) })
                    : t('alerts.reason_keyword', { keyword: escapeHtml(match.keyword) });
                const text = t('alerts.new_lot', {
                    reason,
                    link,
                    title: a.title,
                    price: a.current_price
                });
                return deliver(bot, userId, 'alert', {
                    text,
                    photoId: a.photo_id,
                    replyMarkup,
                    dedupeKey: `alert:${chatId}:${messageId}`
                })
                    .catch(err => console.error(`Failed to send new-lot alert to ${userId}:`, err.message));
            }));
            if (i + CHUNK < entries.length) await new Promise(r => setTimeout(r, 1000));
        }
    } catch (err) {
        console.error(`New-lot alerts for ${chatId}:${messageId} failed:`, err.message);
    }
}

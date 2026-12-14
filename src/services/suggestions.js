/**
 * Category and starting-bid suggestions for the posting wizards, drawn from
 * past lots whose titles look like the one being posted.
 *
 * Similarity is word overlap weighted by rarity (IDF): sharing "Wii" with a
 * past lot counts for a lot, sharing "гра" or "Nintendo" for little. History is
 * a few thousand short titles, so it is scored in full on every call.
 */
import { q } from './db.js';
import { t, getCurrency } from './i18n.js';
import { escapeHtml } from '../utils/utils.js';
import { decodeEntities } from '../utils/html.js';

/** Share of the new title's word weight a past lot must cover to count as similar. */
const MIN_SCORE = 0.5;

/** Most similar lots considered. */
const MAX_MATCHES = 10;

/** Past lots listed under the starting-bid hint. */
const MAX_EXAMPLES = 3;

/** Words that say nothing about the item. */
const STOPWORDS = new Set([
    'для', 'та', 'і', 'й', 'в', 'у', 'з', 'із', 'зі', 'на', 'до', 'від', 'по', 'без', 'лот',
    'the', 'of', 'and', 'for', 'with', 'in', 'on', 'a', 'an'
]);

/**
 * Splits a title into distinct lower-cased words. Single letters are dropped,
 * single digits kept: "Metal Gear Solid 2" and "… 3" are different games.
 *
 * @param {string} title
 * @returns {Set<string>}
 */
export function tokenize(title) {
    // Stored titles are HTML-escaped ("Tom &amp; Jerry"): split what people see.
    const words = decodeEntities(String(title || '')).toLocaleLowerCase().split(/[^\p{L}\p{N}]+/u);
    return new Set(words.filter(w => w && !STOPWORDS.has(w) && (w.length > 1 || /\d/.test(w))));
}

/**
 * Past lots most similar to `title`, best first.
 *
 * @param {string} title
 * @param {Array<{title: string}>} [history] - Defaults to every stored auction.
 * @returns {Array<Object>} History rows, each with a `score` in (0, 1].
 */
export function findSimilarLots(title, history = q.getSuggestionHistory.all()) {
    const query = tokenize(title);
    if (query.size === 0 || history.length === 0) return [];

    const docs = history.map(row => ({ row, words: tokenize(row.title) }));
    const docFreq = new Map();
    for (const { words } of docs) {
        for (const w of words) {
            if (query.has(w)) docFreq.set(w, (docFreq.get(w) || 0) + 1);
        }
    }
    // Smoothed, so a word no past lot has still carries weight: a title made
    // mostly of unseen words shouldn't match on its one common word.
    const idf = (w) => Math.log((docs.length + 1) / ((docFreq.get(w) || 0) + 1)) + 1;
    const total = [...query].reduce((sum, w) => sum + idf(w), 0);

    const matches = [];
    // Newest first, so ties go to the more recent lot.
    for (let i = docs.length - 1; i >= 0; i--) {
        const { row, words } = docs[i];
        let shared = 0;
        for (const w of query) if (words.has(w)) shared += idf(w);
        const score = shared / total;
        if (score >= MIN_SCORE) matches.push({ ...row, score });
    }
    return matches.sort((a, b) => b.score - a.score).slice(0, MAX_MATCHES);
}

/**
 * The category most similar lots were filed under, if one clearly leads.
 *
 * @param {Array<Object>} matches - From findSimilarLots.
 * @param {string[]} options - Categories currently on offer.
 * @returns {?string} One of `options`, or null.
 */
export function suggestCategory(matches, options) {
    const votes = new Map();
    let total = 0;
    for (const m of matches) {
        if (!m.category || !options.includes(m.category)) continue;
        votes.set(m.category, (votes.get(m.category) || 0) + m.score);
        total += m.score;
    }
    let best = null;
    for (const [category, weight] of votes) {
        if (!best || weight > votes.get(best)) best = category;
    }
    return best && votes.get(best) / total >= 0.5 ? best : null;
}

/**
 * A starting bid from what similar finished lots started at. Only lots that
 * sold count towards the number: an unsold lot's start was too high for it.
 * Starts of 0 or 1 ("from one") are a way of running the auction rather than a
 * view of the item's worth, so they count only when nothing else is there.
 *
 * @param {Array<Object>} matches - From findSimilarLots.
 * @returns {?{amount: number, count: number, low: number, high: number, examples: Object[]}}
 */
export function suggestMinBid(matches) {
    const finished = matches.filter(m => m.status === 'finished' && m.min_bid != null);
    const soldStarts = finished.filter(m => m.sold).map(m => m.min_bid).sort((a, b) => a - b);
    const priced = soldStarts.filter(p => p > 1);
    const starts = priced.length > 0 ? priced : soldStarts;
    if (starts.length === 0) return null;
    return {
        // Lower middle for an even count, so the suggestion is a start some lot really used.
        amount: starts[Math.floor((starts.length - 1) / 2)],
        count: starts.length,
        low: starts[0],
        high: starts[starts.length - 1],
        examples: finished.slice(0, MAX_EXAMPLES)
    };
}

/**
 * Suggestions for a lot about to be posted, computed once when its title is
 * set and kept on the wizard session.
 *
 * @param {string} title
 * @param {string[]} categoryOptions
 * @returns {{category: ?string, minBid: ?Object}}
 */
export function buildSuggestions(title, categoryOptions = []) {
    try {
        const matches = findSimilarLots(title);
        return {
            category: suggestCategory(matches, categoryOptions),
            minBid: suggestMinBid(matches)
        };
    } catch (e) {
        // A hint is never worth breaking the wizard over.
        console.error('Failed to build lot suggestions:', e.message);
        return { category: null, minBid: null };
    }
}

/**
 * Line appended to the category prompt, or '' with nothing to suggest.
 *
 * @param {?Object} suggestions - From buildSuggestions.
 * @returns {string}
 */
export function formatCategoryHint(suggestions) {
    if (!suggestions?.category) return '';
    return '\n\n' + t('admin.suggest_category', { category: escapeHtml(suggestions.category) });
}

/** A plain-text title cut to 60 characters for the hint. */
function shortTitle(title) {
    return title.length > 60 ? title.slice(0, 59) + '…' : title;
}

/**
 * Block appended to the minimum-bid prompt, or '' with nothing to suggest.
 *
 * @param {?Object} suggestions - From buildSuggestions.
 * @returns {string}
 */
export function formatMinBidHint(suggestions) {
    const s = suggestions?.minBid;
    if (!s) return '';
    const cur = getCurrency();
    const range = s.low === s.high ? `${s.low}` : `${s.low}–${s.high}`;
    const lines = s.examples.map(m => t('admin.suggest_min_bid_example', {
        title: escapeHtml(shortTitle(decodeEntities(m.title))),
        price: m.min_bid,
        cur,
        mark: m.sold ? '✅' : '❌'
    }));
    return '\n\n' + t('admin.suggest_min_bid', { count: s.count, range, amount: s.amount, cur })
        + '\n' + lines.join('\n');
}

/**
 * Keyboard row offering the suggested category, or null.
 *
 * @param {?Object} suggestions
 * @param {string[]} options - The session's category snapshot; buttons carry indexes into it.
 * @param {string} prefix - Callback prefix of the category buttons.
 * @returns {?Object[]}
 */
export function categorySuggestionRow(suggestions, options, prefix) {
    const index = suggestions?.category ? options.indexOf(suggestions.category) : -1;
    if (index < 0) return null;
    return [{ text: `⭐ ${options[index]}`, callback_data: `${prefix}:${index}`, style: 'success' }];
}

/**
 * Keyboard row offering the suggested starting bid, or null.
 *
 * @param {?Object} suggestions
 * @param {string} callbackPrefix - e.g. 'post_minbid'.
 * @returns {?Object[]}
 */
export function minBidSuggestionRow(suggestions, callbackPrefix) {
    const s = suggestions?.minBid;
    if (!s) return null;
    return [{
        text: t('admin.kb.use_min_bid', { amount: s.amount, cur: getCurrency() }),
        callback_data: `${callbackPrefix}:${s.amount}`,
        style: 'success'
    }];
}

/**
 * Puts `row` above the keyboard's existing rows; the keyboard unchanged when null.
 */
export function prependRow(kb, row) {
    return row ? { inline_keyboard: [row, ...kb.inline_keyboard] } : kb;
}

import { addYears, isBefore, parse, setYear } from 'date-fns';
import { toZonedTime } from 'date-fns-tz';
import { t, getCurrency } from '../services/i18n.js';
import { buildAuctionText, sanitizeHtml, stripStatusTags } from './utils.js';
import { q } from '../services/db.js';

/**
 * Escapes a string for use in a regular expression.
 * 
 * @param {string} string - The string to escape.
 * @returns {string} The escaped string.
 */
export function escapeRegExp(string) {
    return string.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Reconstructs the auction text by replacing the technical parts (min bid, step, end date)
 * with new values, while keeping the description part intact.
 * 
 * @param {string} fullText - The full auction post text.
 * @param {Object} newData - Object with new values (min_bid, step, end_at, is_continuous, continuous_minutes).
 * @returns {string} Reconstructed text.
 */
export function reconstructAuctionText(fullText, newData) {
    return buildAuctionText({
        ...newData,
        full_text: extractDescription(fullText)
    }, false, true);
}

/**
 * Isolates the lot description of an auction post: the header, the technical
 * lines (min bid, step, end date, auction type, price) and the footer are
 * stripped, the rest is returned as is.
 *
 * @param {string} fullText - The full auction post text.
 * @returns {string} The description part.
 */
export function extractDescription(fullText) {
    const minBidLabel = q.getSetting.get('AUCTION_MIN_BID_TEXT')?.value || t('parse.defaults.min_bid');
    const bidStepLabel = q.getSetting.get('AUCTION_BID_STEP_TEXT')?.value || t('parse.defaults.bid_step');
    const endDateLabel = q.getSetting.get('AUCTION_END_DATE_TEXT')?.value || t('parse.defaults.end_date');
    const typeLabel = q.getSetting.get('AUCTION_TYPE_TEXT')?.value || t('parse.defaults.auction_type');
    const header = q.getSetting.get('AUCTION_HEADER')?.value || t('parse.defaults.header');
    const footer = q.getSetting.get('AUCTION_FOOTER')?.value || t('parse.defaults.footer');
    const priceLabel = t('bid.price_label') || 'Ціна';

    const labels = [minBidLabel, bidStepLabel, endDateLabel, typeLabel, priceLabel];
    const isTechLine = line => {
        const trimmed = line.trim().toLowerCase();
        return !!trimmed && labels.some(label => trimmed.startsWith(label.toLowerCase()));
    };

    // 1. Strip header and footer to isolate the content.
    // The post may have gone out before an admin edited AUCTION_HEADER/FOOTER, so
    // the current settings can't be relied on to match what the post carries.
    // The header line is the one tagged with the status hashtag (see
    // buildAuctionText); fall back to the settings for untagged posts.
    let content = fullText || '';
    const tags = [t('parse.status.active'), t('parse.status.finished')];
    const tagIdx = Math.max(...tags.map(tag => content.indexOf(tag)));
    if (tagIdx !== -1) {
        const nl = content.indexOf('\n', tagIdx);
        content = nl === -1 ? '' : content.substring(nl);
    }
    // Status hashtags are re-added by buildAuctionText, so drop any the live
    // post still carries — otherwise they survive into the description and the
    // rebuilt post ends up with a second tag below the header.
    content = stripStatusTags(content);
    for (const h of [header, sanitizeHtml(header)]) {
        if (h && content.startsWith(h)) {
            content = content.substring(h.length).trim();
            break;
        }
    }

    // The footer is everything after the technical lines (min bid, step, end
    // date, auction type), whatever footer text the post was published with.
    let lines = content.split('\n');
    const lastTech = lines.findLastIndex(isTechLine);
    if (lastTech !== -1) {
        lines = lines.slice(0, lastTech + 1);
    } else {
        const f = [footer, sanitizeHtml(footer)].find(f => f && content.endsWith(f));
        if (f) lines = content.substring(0, content.length - f.length).trim().split('\n');
    }

    // 2. Remove technical lines (min bid, step, end date, auction type, price)
    const filteredLines = lines.filter(line => !isTechLine(line));

    return filteredLines.join('\n').trim();
}

/**
 * Parses an auction post text to extract minimum bid, step, and end time.
 * Dynamically builds regular expressions based on configured settings.
 * 
 * @param {string} text - The post text to parse.
 * @param {string} tz - Timezone for date calculation (e.g., 'UTC').
 * @returns {{minBid: number, step: number, end: Date}} Parsed auction data.
 * @throws {Error} If required fields are not found in the text.
 */
export function parsePost(text, tz) {
    const minBidLabel = q.getSetting.get('AUCTION_MIN_BID_TEXT')?.value || t('parse.defaults.min_bid');
    const bidStepLabel = q.getSetting.get('AUCTION_BID_STEP_TEXT')?.value || t('parse.defaults.bid_step');
    const endDateLabel = q.getSetting.get('AUCTION_END_DATE_TEXT')?.value || t('parse.defaults.end_date');

    const reMin = new RegExp(`${escapeRegExp(minBidLabel)}:\\s*([\\d\\s]+)`, 'i');
    const reStep = new RegExp(`${escapeRegExp(bidStepLabel)}:\\s*([\\d\\s]+)`, 'i');
    const reEnd = new RegExp(`${escapeRegExp(endDateLabel)}:\\s*([0-3]?\\d\\.[01]?\\d)\\s*(?:о|at)?\\s*([0-2]?\\d:[0-5]\\d)`, 'i');

    const m1 = reMin.exec(text || '');
    const m2 = reStep.exec(text || '');
    const m3 = reEnd.exec(text || '');
    if (!m1 || !m2 || !m3) throw new Error(t('parse.error'));

    const minBid = parseInt(m1[1].replace(/\s+/g, ''), 10);
    const step   = parseInt(m2[1].replace(/\s+/g, ''), 10);

    const [dd, mm] = m3[1].split('.').map(Number);
    const [HH, MM] = m3[2].split(':').map(Number);
    const nowZ = toZonedTime(new Date(), tz);
    let end = setYear(parse(`${dd}.${mm} ${HH}:${MM}`, 'd.M H:mm', nowZ), nowZ.getFullYear());
    if (isBefore(end, nowZ)) end = addYears(end, 1);
    return { minBid, step, end };
}

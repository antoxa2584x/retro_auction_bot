/**
 * The lot's post in the channel, in either of its two forms:
 *
 * - classic: a photo with the lot text as its caption and the bid buttons as an
 *   inline keyboard under it, extra photos as a separate album replying to it;
 * - rich: one rich message (Bot API 10.3) with every photo in a slideshow and
 *   the buttons inside the post itself. Buttons in the post don't hide the
 *   "Leave a comment" bar the way an inline keyboard does, and the gallery is
 *   part of the post rather than a reply under it.
 *
 * New lots go out rich unless the POST_FORMAT setting is 'classic'. Lots
 * already live stay whatever they were posted as: `post_kind` on the auction
 * row says which, and every edit goes through here so it picks the right call.
 *
 * `full_text` stays the caption-style HTML in both forms. The website and the
 * restart flows read it, and the rich post is rendered from it on every edit.
 */
import { InputFile, TelegramApiError } from 'node-telegram-bot-api';
import { q } from '../services/db.js';
import { logWarn } from '../services/logger.js';
import { t, getCurrency } from '../services/i18n.js';
import { truncateCaption, stripHtml } from './html.js';

export const RICH = 'rich';

/** True when new lots should be posted as rich messages. */
export function useRichPosts() {
    return q.getSetting.get('POST_FORMAT')?.value !== 'classic';
}

/** Telegram allows up to 50 media in one rich message. */
const MAX_RICH_MEDIA = 50;

function escapeAttr(value) {
    return String(value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

/**
 * Turns caption-style HTML (inline tags, `\n` line breaks) into one rich
 * paragraph with a `<br/>` per line break. Separate `<p>` blocks would render
 * with no gap between them, losing the blank lines the caption relies on.
 */
export function captionToRichHtml(text) {
    return `<p>${String(text || '').trim().replace(/\n/g, '<br/>')}</p>`;
}

/**
 * Lifts the lot name out of the text into a heading. The name is the first
 * line of the description (see deriveTitle), right under the post header
 * ("🎮 Аукціон! #активний"), so the text is split around that line: the header
 * stays above the heading and the rest goes below it, the name shown once.
 *
 * @param {string} text - Caption-style HTML of the lot.
 * @param {string} [title] - The lot title as stored (safe HTML).
 * @returns {{before: string, heading: string, after: string}} Without a title,
 *   or when no line is just the name, `heading` is empty (or the text stays
 *   whole in `after`, under the heading).
 */
export function splitTitle(text, title) {
    const name = stripHtml(title || '');
    const whole = String(text || '');
    if (!name) return { before: '', heading: '', after: whole };
    const lines = whole.split('\n');
    const at = lines.findIndex(line => stripHtml(line) === name);
    const heading = `<h3>${name}</h3>`;
    if (at === -1) return { before: '', heading, after: whole };
    return {
        before: lines.slice(0, at).join('\n').trim(),
        heading,
        after: lines.slice(at + 1).join('\n').trim()
    };
}

/** Plain, lower-cased labels of the technical lines (min bid, step, end, type, price). */
function technicalLabels() {
    const setting = (key, fallback) => q.getSetting.get(key)?.value || t(fallback);
    return [
        setting('AUCTION_MIN_BID_TEXT', 'parse.defaults.min_bid'),
        setting('AUCTION_BID_STEP_TEXT', 'parse.defaults.bid_step'),
        setting('AUCTION_END_DATE_TEXT', 'parse.defaults.end_date'),
        setting('AUCTION_TYPE_TEXT', 'parse.defaults.auction_type'),
        t('bid.price_label'),
    ].map(label => stripHtml(label).toLowerCase()).filter(Boolean);
}

/**
 * Splits the part of a lot's text below its name into what the rich layout
 * shows differently: the description (with the seller line), the technical
 * lines as label/value rows, the notes a row carried after " — " (the auction
 * type's explanation), and the footer below them.
 *
 * Works from the stored text rather than the row's numbers, so labels edited
 * in the settings and an end date a late bid moved come through as posted.
 *
 * @param {string} text - Caption-style HTML below the lot name.
 * @returns {{description: string, rows: string[][], notes: string[], footer: string}|null}
 *   null when the text has no technical lines (a hand-typed post, say).
 */
export function splitLotBody(text) {
    const lines = String(text || '').split('\n');
    const labels = technicalLabels();
    const isTechnical = line => {
        const plain = stripHtml(line).toLowerCase();
        return !!plain && labels.some(label => plain.startsWith(label));
    };
    const first = lines.findIndex(isTechnical);
    if (first === -1) return null;
    const last = lines.findLastIndex(isTechnical);

    const rows = [];
    const notes = [];
    for (const line of lines.slice(first, last + 1)) {
        const colon = line.indexOf(':');
        if (!line.trim()) continue;
        if (!isTechnical(line) || colon === -1) {
            notes.push(line.trim());
            continue;
        }
        let value = line.slice(colon + 1).trim();
        const dash = value.indexOf(' — ');
        if (dash !== -1) {
            notes.push(value);
            value = value.slice(0, dash).trim();
        }
        rows.push([line.slice(0, colon).trim(), value]);
    }
    return {
        description: lines.slice(0, first).join('\n').trim(),
        rows,
        notes,
        footer: lines.slice(last + 1).join('\n').trim()
    };
}

/** The finished-lot banner: what it sold for, or that nobody bid. */
function outcomeHtml(outcome) {
    if (!outcome) return '';
    const text = outcome.sold
        ? t('rich.sold', { price: outcome.price, cur: getCurrency() })
        : t('rich.unsold');
    return `<aside>${text}</aside>`;
}

/**
 * The lot text below its name, laid out: description, a divider, the
 * technical lines as a table, and the auction terms folded into a details
 * block. Text without technical lines stays one paragraph.
 */
function bodyHtml(text) {
    const sections = splitLotBody(text);
    if (!sections) return [captionToRichHtml(text)];
    const parts = [];
    if (sections.description) parts.push(captionToRichHtml(sections.description));
    if (sections.rows.length) {
        // A blank line between the description and the table. No divider: it
        // looked bad on mobile.
        if (parts.length) parts.push('<p><br/></p>');
        parts.push(`<table compact>${sections.rows.map(([label, value]) => `<tr><td>${label}</td><td>${value}</td></tr>`).join('')}</table>`);
    }
    const terms = [...sections.notes, sections.footer].filter(Boolean);
    if (terms.length) {
        // Blank lines between the terms, like the gaps they had in the caption.
        parts.push(`<details><summary>${t('rich.terms')}</summary>${terms.map(captionToRichHtml).join('<p><br/></p>')}</details>`);
    }
    return parts;
}

/** Renders an inline keyboard as rich-message button rows. */
export function keyboardToRichHtml(kb) {
    const rows = [];
    for (const row of kb?.inline_keyboard || []) {
        // Only link and callback buttons are rendered; a type this doesn't know
        // would make Telegram refuse the whole post.
        const buttons = row.filter(b => b.url || b.callback_data != null).map(b => {
            const attrs = b.url
                ? ['type="url"', `url="${escapeAttr(b.url)}"`]
                : ['type="callback_data"', `data="${escapeAttr(b.callback_data)}"`];
            if (b.style) attrs.push(`style="${escapeAttr(b.style)}"`);
            return `<tg-button ${attrs.join(' ')}>${escapeAttr(b.text)}</tg-button>`;
        });
        // A rich row holds at most 8 buttons; wrap instead of dropping any.
        for (let i = 0; i < buttons.length; i += 8) rows.push(`<tg-button-row>${buttons.slice(i, i + 8).join('')}</tg-button-row>`);
    }
    return rows.join('\n');
}

/**
 * Builds the InputRichMessage for a lot.
 *
 * @param {string} text - Caption-style HTML of the lot.
 * @param {string[]} photoIds - file_ids, main photo first.
 * @param {Object} [kb] - Inline keyboard to render as in-post buttons.
 * @param {Object} [options]
 * @param {string} [options.title] - Lot title, shown as a heading after the post header.
 * @param {Buffer} [options.mainUpload] - Bytes to upload in place of photoIds[0] (the watermarked main photo).
 * @param {{sold: boolean, price?: number}} [options.outcome] - A finished lot's result, shown under the name.
 * @param {string} [options.banner] - HTML for a banner right after the photos.
 * @param {string} [options.note] - HTML line shown right above the buttons.
 */
export function buildRichLot(text, photoIds = [], kb = null, { title = null, mainUpload = null, outcome = null, banner = null, note = null } = {}) {
    const ids = [...new Set(photoIds.filter(Boolean))].slice(0, MAX_RICH_MEDIA);
    const media = ids.map((id, i) => ({
        id: `p${i}`,
        media: {
            type: 'photo',
            media: i === 0 && mainUpload ? new InputFile(mainUpload, { filename: 'photo.jpg', contentType: 'image/jpeg' }) : id,
        },
    }));
    const imgs = media.map(m => `<img src="tg://photo?id=${m.id}"/>`).join('');
    const parts = [];
    if (media.length > 1) parts.push(`<tg-slideshow>${imgs}</tg-slideshow>`);
    else if (media.length === 1) parts.push(imgs);
    // A free-text banner (the bid confirmation's amount or result) is what the
    // message is about, so it comes right after the photos; a finished lot's
    // outcome sits under its name.
    if (banner) parts.push(`<aside>${banner}</aside>`);
    const { before, heading, after } = splitTitle(text, title);
    if (before) parts.push(captionToRichHtml(before));
    if (heading) parts.push(heading);
    const outcomeBanner = banner ? '' : outcomeHtml(outcome);
    if (outcomeBanner) parts.push(outcomeBanner);
    parts.push(...bodyHtml(after));
    if (note) parts.push(captionToRichHtml(note));
    const buttons = keyboardToRichHtml(kb);
    if (buttons) parts.push(buttons);
    const message = { html: parts.join('\n') };
    if (media.length) message.media = media;
    return message;
}

/** The largest size of the first photo in a sent rich message: the stored main photo. */
function firstRichPhotoId(message) {
    const walk = (blocks = []) => {
        for (const block of blocks) {
            if (block.type === 'photo' && Array.isArray(block.photo) && block.photo.length) {
                return block.photo[block.photo.length - 1].file_id;
            }
            const nested = walk(block.blocks);
            if (nested) return nested;
        }
        return null;
    };
    return walk(message?.rich_message?.blocks);
}

/**
 * Sends a new lot post, without buttons: they link to the post's own
 * message_id, which only exists once it's sent (see attachAuctionKeyboard).
 *
 * @param {TelegramClient} bot
 * @param {number} chatId - Channel to post to.
 * @param {Object} params
 * @param {string} params.text - Caption-style HTML of the lot.
 * @param {string} [params.title] - Lot title, the rich post's heading.
 * @param {string[]} [params.photoIds] - file_ids, main photo first.
 * @param {Buffer} [params.mainUpload] - Watermarked main photo to upload instead of photoIds[0].
 * @param {Object} [params.uploadOptions] - File options for the classic upload.
 * @returns {Promise<{msg: Object, kind: string|null, mainPhotoId: string|null}>}
 *   `kind` is RICH or null (classic); `mainPhotoId` is the file_id to store as the
 *   main photo (a fresh one when the watermarked bytes were uploaded).
 */
export async function sendLotPost(bot, chatId, { text, title = null, photoIds = [], mainUpload = null, uploadOptions } = {}) {
    const mainId = photoIds[0] || null;

    if (useRichPosts()) {
        try {
            const msg = await bot.sendRichMessage(chatId, buildRichLot(text, photoIds, null, { title, mainUpload }));
            let mainPhotoId = mainId;
            if (mainUpload) {
                mainPhotoId = firstRichPhotoId(msg);
                if (!mainPhotoId) {
                    // Later edits re-render from file_ids, so without the uploaded
                    // one the post loses its watermark on the first edit.
                    logWarn('rich_post_upload_id_missing', { chat_id: chatId, message_id: msg.message_id });
                    mainPhotoId = mainId;
                }
            }
            return { msg, kind: RICH, mainPhotoId };
        } catch (e) {
            // Fall back only when Telegram definitely refused the message. A
            // timeout or dropped connection may have published it anyway, and a
            // classic copy would leave a duplicate lot with no row behind it; a
            // flood wait would hit the classic post too.
            if (!richRefused(e)) throw e;
            logWarn('rich_post_failed_fallback_classic', { chat_id: chatId, error: e });
        }
    }

    if (mainId) {
        const msg = await bot.sendPhoto(chatId, mainUpload || mainId, {
            caption: truncateCaption(text),
            parse_mode: 'HTML'
        }, mainUpload ? uploadOptions : undefined);
        const mainPhotoId = mainUpload ? (msg.photo?.[msg.photo.length - 1]?.file_id || mainId) : mainId;
        return { msg, kind: null, mainPhotoId };
    }
    const msg = await bot.sendMessage(chatId, text, { parse_mode: 'HTML' });
    return { msg, kind: null, mainPhotoId: null };
}

function photoIdsOf(row) {
    const ids = row.photo_ids ? row.photo_ids.split(',') : [];
    if (row.photo_id && !ids.includes(row.photo_id)) ids.unshift(row.photo_id);
    return ids;
}

function storedKb(row) {
    try { return row.post_kb ? JSON.parse(row.post_kb) : null; } catch { return null; }
}

/** True when Telegram answered a rich message with a refusal, not a lost connection or a flood wait. */
function richRefused(e) {
    return e?.cause instanceof TelegramApiError && e.response?.status === 400;
}

/**
 * The bid confirmation a user gets in their private chat: the lot laid out
 * like its channel post, a banner with the amount (or the outcome of the
 * bid), the seller's rating and the confirm buttons.
 *
 * @param {Object} row - The auction row.
 * @param {Object} params
 * @param {string} params.banner - HTML for the banner under the name.
 * @param {Object} [params.kb] - Inline keyboard to render as buttons.
 * @param {string} [params.note] - HTML line above the buttons (the seller rating).
 */
export function buildBidConfirm(row, { banner, kb = null, note = null }) {
    return buildRichLot(row.full_text || row.title, photoIdsOf(row), kb, { title: row.title, banner, note });
}

/**
 * Sends a bid confirmation: rich like the channel posts (see buildBidConfirm),
 * or the classic photo + caption when rich posts are off or Telegram refuses one.
 *
 * @param {TelegramClient} bot
 * @param {number} chatId - The user's private chat.
 * @param {Object} row - The auction row.
 * @param {Object} params - buildBidConfirm's params, plus `classicText`: the caption-style text for the fallback.
 */
export async function sendBidConfirm(bot, chatId, row, { banner, kb, note, classicText }) {
    if (useRichPosts()) {
        try {
            return await bot.sendRichMessage(chatId, buildBidConfirm(row, { banner, kb, note }));
        } catch (e) {
            if (!richRefused(e)) throw e;
            logWarn('rich_bid_confirm_failed_fallback_classic', { chat_id: chatId, error: e });
        }
    }
    const opts = { parse_mode: 'HTML', reply_markup: kb };
    return row.photo_id
        ? bot.sendPhoto(chatId, row.photo_id, { ...opts, caption: truncateCaption(classicText) })
        : bot.sendMessage(chatId, classicText, opts);
}

/**
 * Rewrites a bid confirmation in place, in whichever form it was sent.
 *
 * @param {TelegramClient} bot
 * @param {Object} message - The confirmation message, from the callback query.
 * @param {Object|null} row - The auction row; without it the rich form is just the banner.
 * @param {Object} params - buildBidConfirm's params, plus `classicText` for a classic message.
 */
export async function editBidConfirm(bot, message, row, { banner, kb = null, note, classicText }) {
    const target = { chat_id: message.chat.id, message_id: message.message_id };
    // A rich message carries neither text nor a caption.
    const isRich = !!message.rich_message || (message.text === undefined && message.caption === undefined);
    if (isRich) {
        const rich = row ? buildBidConfirm(row, { banner, kb, note }) : buildRichLot(`<b>${banner}</b>`, [], kb);
        return bot.editRichMessage(rich, target);
    }
    const opts = { ...target, parse_mode: 'HTML' };
    if (kb) opts.reply_markup = kb;
    return message.photo
        ? bot.editMessageCaption(truncateCaption(classicText), opts)
        : bot.editMessageText(classicText, opts);
}

/** Pending rich edits per post, so they reach Telegram in the order they were made. */
const richEdits = new Map();

/**
 * Rewrites a rich post whole and remembers the buttons it now shows.
 *
 * A rich post has no separate caption and keyboard: every edit resends both.
 * Edits for one post are chained, and whatever the caller didn't pass is read
 * from the row when the edit actually runs, so a slow edit can't put back text
 * or buttons a later one already replaced.
 *
 * @param {Object} change - `text` and/or `kb`; an omitted field keeps the current one.
 */
function editRich(bot, chatId, messageId, change) {
    const key = `${chatId}:${messageId}`;
    const run = async () => {
        const row = q.getAuction.get(chatId, messageId);
        if (!row) return;
        const text = 'text' in change ? change.text : row.full_text;
        const kb = 'kb' in change ? change.kb : storedKb(row);
        // The row is marked finished before the closing edits run, so they show the result.
        const outcome = row.status === 'finished' ? { sold: !!row.leader_id, price: row.current_price } : null;
        await bot.editRichMessage(buildRichLot(text, photoIdsOf(row), kb, { title: row.title, outcome }), { chat_id: chatId, message_id: messageId });
        q.setPostKb.run(kb ? JSON.stringify(kb) : null, chatId, messageId);
    };
    const next = (richEdits.get(key) || Promise.resolve()).catch(() => {}).then(run);
    richEdits.set(key, next);
    next.finally(() => { if (richEdits.get(key) === next) richEdits.delete(key); }).catch(() => {});
    return next;
}

/**
 * Replaces the buttons on a lot post. Errors are Telegram's, unchanged, so
 * callers keep matching "message is not modified" and the privacy errors.
 *
 * @param {TelegramClient} bot
 * @param {number} chatId
 * @param {number} messageId
 * @param {Object} kb - Inline keyboard.
 */
export async function editLotKeyboard(bot, chatId, messageId, kb) {
    const row = q.getAuction.get(chatId, messageId);
    if (row?.post_kind === RICH) return editRich(bot, chatId, messageId, { kb });
    return bot.editMessageReplyMarkup(kb, { chat_id: chatId, message_id: messageId });
}

/**
 * Replaces the text of a lot post, and its buttons too when `kb` is given.
 * The caller stores the new text in full_text.
 *
 * @param {TelegramClient} bot
 * @param {Object} row - The auction row (chat_id, message_id, photo_id, post_kind, ...).
 * @param {string} text - New caption-style HTML.
 * @param {Object} [kb] - Inline keyboard; omitted keeps the current one.
 */
export async function editLotText(bot, row, text, kb) {
    if (row.post_kind === RICH) {
        return editRich(bot, row.chat_id, row.message_id, kb === undefined ? { text } : { text, kb });
    }
    const opts = { chat_id: row.chat_id, message_id: row.message_id, parse_mode: 'HTML' };
    if (kb !== undefined) opts.reply_markup = kb;
    return row.photo_id
        ? bot.editMessageCaption(truncateCaption(text), opts)
        : bot.editMessageText(text, opts);
}

import { CHANNEL_USERNAME, TZ } from '../config/env.js';
import { q } from '../services/db.js';
import { t, getCurrency } from '../services/i18n.js';
import { formatInTimeZone } from 'date-fns-tz';
import { addDays, set } from 'date-fns';

/**
 * Generates a direct link to a Telegram channel post.
 * 
 * @param {number} chatId - Chat ID (can be -100...).
 * @param {number} messageId - Message ID in the channel.
 * @returns {string} URL link to the message.
 */
export function getAuctionLink(chatId, messageId) {
    if (CHANNEL_USERNAME) {
        return `https://t.me/${CHANNEL_USERNAME.replace('@', '')}/${messageId}`;
    }
    // For private channels, we use c/ID format. 
    // Telegram IDs usually start with -100, we need to remove it for the link.
    const cleanId = Math.abs(chatId).toString().replace(/^100/, '');
    return `https://t.me/c/${cleanId}/${messageId}`;
}

/**
 * The href to put on a user mention in message text.
 *
 * Prefers a public t.me/<nick> link: a tg://user?id= text link only opens for
 * readers whose client already knows the user and is otherwise dead, unlike a
 * tg://user?id= inline button, which Telegram resolves server-side. Users with
 * no known @username still get the id link as a best effort.
 *
 * @param {number} userId - Telegram user ID.
 * @param {string} [username] - Known @username; looked up when omitted.
 * @returns {string} URL.
 */
export function userHref(userId, username) {
    const nick = username || q.getUsernameFromAnywhere.get({ id: userId })?.username;
    if (nick) return `https://t.me/${String(nick).replace('@', '')}`;
    return `tg://user?id=${userId}`;
}

/**
 * Formats a user mention link based on available information.
 *
 * @param {number} userId - Telegram user ID.
 * @param {string} [name] - User's name to display.
 * @param {string} [username] - Telegram @username.
 * @returns {string} HTML-formatted link.
 */
export function formatUserLink(userId, name, username) {
    const href = userHref(userId, username);
    if (name) {
        return `<a href="${href}">${escapeHtml(String(name))}</a>`;
    }
    if (href.startsWith('https://')) {
        const cleanNick = href.slice('https://t.me/'.length);
        return `<a href="${href}">@${escapeHtml(cleanNick)}</a>`;
    }
    return `<a href="${href}">ID ${userId}</a>`;
}

/**
 * Formats a user link by looking up the user in the database.
 *
 * @param {number} userId - Telegram user ID.
 * @param {{name?: string}} [opts] - Display name to use instead of the looked-up one.
 * @returns {string} HTML-formatted link.
 */
export function formatUserLinkById(userId, opts = {}) {
    if (!userId) return t('admin.not_set');
    const href = userHref(userId);
    const nickLabel = href.startsWith('https://') ? '@' + href.slice('https://t.me/'.length) : null;
    const displayName = opts.name || q.getUserFromAnywhere.get(userId, userId, userId, userId)?.name || nickLabel || `ID ${userId}`;
    return `<a href="${href}">${escapeHtml(String(displayName))}</a>`;
}

/**
 * The mention shown in the "lot from ..." line of an auction post.
 *
 * Prefers a public t.me/<nick> link: the post lives in the channel, where a
 * tg://user?id= mention only resolves for readers whose client already knows
 * the user. Lots submitted before the poster's handle was stored (see the
 * pending_auctions migration in services/db.js) fall back to the id lookup.
 *
 * @param {{user_id: number, username?: string|null, first_name?: string|null, last_name?: string|null}} data - Pending auction row.
 * @returns {string} HTML-formatted link.
 */
export function formatPosterLink(data) {
    if (data.username) {
        const cleanNick = String(data.username).replace('@', '');
        return `<a href="https://t.me/${cleanNick}">@${escapeHtml(cleanNick)}</a>`;
    }
    const name = [data.first_name, data.last_name].filter(Boolean).join(' ');
    if (name) return `<a href="${userHref(data.user_id)}">${escapeHtml(name)}</a>`;
    return formatUserLinkById(data.user_id);
}

/**
 * The contact value to store on an auction for a given admin.
 *
 * Admins without a Telegram @username are still reachable by id — the same form
 * user-submitted auctions use — and formatContactLink renders both.
 *
 * @param {{user_id: number, username?: string|null}} admin - Row from the admins table.
 * @returns {string} "@nick" or "tg://user?id=...".
 */
export function adminContactValue(admin) {
    return admin.username ? '@' + admin.username : `tg://user?id=${admin.user_id}`;
}

/**
 * The label for an admin in the contact picker: their @username when they have
 * one, otherwise their name, falling back to the raw id.
 *
 * @param {{user_id: number, username?: string|null, first_name?: string|null, last_name?: string|null}} admin
 * @returns {string} Plain text — inline button labels aren't HTML-parsed.
 */
export function adminContactLabel(admin) {
    if (admin.username) return '@' + admin.username;
    const name = [admin.first_name, admin.last_name].filter(Boolean).join(' ');
    return name || `ID ${admin.user_id}`;
}

/**
 * Formats a contact link (either username or tg://user?id=...) with a display name.
 * 
 * @param {string} nickname - The contact nickname or link.
 * @returns {string} HTML-formatted link.
 */
export function formatContactLink(nickname) {
    if (!nickname) return t('admin.not_set');

    if (String(nickname).startsWith('tg://')) {
        const idMatch = String(nickname).match(/id=(\d+)/);
        if (idMatch) {
            return formatUserLinkById(Number(idMatch[1]));
        }
        return `<a href="${nickname}">${escapeHtml(String(nickname))}</a>`;
    }

    const cleanNick = String(nickname).replace('@', '');
    return `<a href="https://t.me/${cleanNick}">@${escapeHtml(cleanNick)}</a>`;
}

/**
 * Safely updates a message, using either editMessageText or editMessageCaption
 * depending on whether the message has a photo/video.
 * 
 * @param {TelegramBot} bot - Telegram bot instance.
 * @param {number|string} chatId - Chat ID.
 * @param {number} messageId - Message ID.
 * @param {string} text - New text or caption.
 * @param {Object} [options={}] - Additional options (reply_markup, parse_mode, etc.).
 * @returns {Promise<Message|boolean>}
 */
export async function safeEditMessage(bot, chatId, messageId, text, options = {}) {
    try {
        // We first try editMessageText. If it fails with "there is no text in the message to edit",
        // it means it's a media message, so we use editMessageCaption.
        return await bot.editMessageText(text, { chat_id: chatId, message_id: messageId, ...options });
    } catch (e) {
        if (e.message.includes('there is no text in the message to edit')) {
            const { parse_mode, reply_markup } = options;
            return await bot.editMessageCaption(text, { caption: text, chat_id: chatId, message_id: messageId, parse_mode, reply_markup });
        }
        if (e.message.includes('message is not modified')) {
            return true;
        }
        // Last-resort safety net: malformed HTML (e.g. an unclosed <b> from a
        // truncated title) would otherwise crash the handler. Retry once with
        // all tags stripped so the user still gets a (plain) readable message.
        if (e.message.includes("can't parse entities")) {
            const plain = stripHtml(text);
            try {
                return await bot.editMessageText(plain, { chat_id: chatId, message_id: messageId, ...options });
            } catch (e2) {
                if (e2.message.includes('there is no text in the message to edit')) {
                    const { reply_markup } = options;
                    return await bot.editMessageCaption(plain, { caption: plain, chat_id: chatId, message_id: messageId, parse_mode: options.parse_mode, reply_markup });
                }
                if (e2.message.includes('message is not modified')) return true;
                throw e2;
            }
        }
        throw e;
    }
}

/**
 * Escapes HTML special characters to prevent injection when using HTML parse mode.
 * 
 * @param {string} str - String to escape.
 * @returns {string} Escaped string.
 */
export function escapeHtml(str) {
    if (!str) return '';
    return str
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

/**
 * Sanitizes a string containing HTML, allowing only tags supported by Telegram.
 * It also handles common Markdown-to-HTML tags like <p> or <div> by converting them to newlines.
 * 
 * Supported tags: <b>, <i>, <u>, <s>, <a>, <code>, <pre>.
 * 
 * @param {string} html - HTML string to sanitize.
 * @returns {string} Sanitized string.
 */
export function sanitizeHtml(html) {
    if (!html) return '';

    // Convert <p>, <div>, <br>, <li> to newlines
    let text = html
        .replace(/<(p|div|br|li)[^>]*>/gi, '\n')
        .replace(/<\/(p|div|li)>/gi, '');

    // Define supported tags
    const supportedTags = ['b', 'strong', 'i', 'em', 'u', 'ins', 's', 'strike', 'del', 'a', 'code', 'pre'];

    // This regex matches any tag: <(/?)tag( [^>]*)?>
    // We replace it with either the original tag (if supported) or an empty string/escaped version.
    // An <a> with no usable href is dropped, and so is its matching </a> — links
    // don't nest, so one flag is enough to remember what happened to the open tag.
    let droppedLink = false;

    text = text.replace(/<(\/?)([a-z1-6]+)([^>]*)>/gi, (match, closingSlash, tagName, attributes) => {
        const lowerTagName = tagName.toLowerCase();
        
        // Map common synonyms to Telegram-supported tags
        let finalTagName = lowerTagName;
        if (lowerTagName === 'strong') finalTagName = 'b';
        if (lowerTagName === 'em') finalTagName = 'i';
        if (lowerTagName === 'ins') finalTagName = 'u';
        if (lowerTagName === 'strike' || lowerTagName === 'del') finalTagName = 's';

        if (supportedTags.includes(finalTagName)) {
            if (finalTagName === 'a') {
                // A closing tag carries no href, so it must be handled before the
                // href check — otherwise every </a> is stripped and the surviving
                // <a href> leaves Telegram with an unterminated entity.
                if (closingSlash) {
                    if (droppedLink) {
                        droppedLink = false;
                        return '';
                    }
                    return '</a>';
                }
                // For <a> tags, we only allow href attribute
                const hrefMatch = attributes.match(/href=["']([^"']*)["']/i);
                if (hrefMatch) {
                    return `<a href="${hrefMatch[1]}">`;
                }
                // If no href, just strip the tag but keep content (handled by returning empty string for tag)
                droppedLink = true;
                return '';
            }
            return `<${closingSlash}${finalTagName}>`;
        }

        // If not supported, strip the tag
        return '';
    });

    // Cleanup multiple consecutive newlines and leading/trailing whitespace
    return text.replace(/\n{3,}/g, '\n\n').trim();
}

/**
 * Strips all HTML tags from a string, leaving only the text content.
 *
 * Used to derive a short plain-text title from the (HTML) auction body. The
 * title is later truncated and embedded raw into other HTML messages, so it
 * must not contain partial/unclosed tags — truncating raw HTML would otherwise
 * cut a tag in half (e.g. a dangling "<b>") and break Telegram's HTML parser.
 *
 * @param {string} html - String possibly containing HTML tags.
 * @returns {string} Plain text with tags removed and whitespace collapsed.
 */
export function stripHtml(html) {
    if (!html) return '';
    return html
        .replace(/<\/?[a-z1-6]+[^>]*>/gi, '')
        .replace(/\s+/g, ' ')
        .trim();
}

/**
 * Derives the auction title from the (HTML) auction body.
 *
 * The title is the first line of the body — cut at the first newline, not at a
 * fixed character count — with HTML tags stripped. Lines that are empty once
 * the tags are removed are skipped, so a body starting with a stray tag or a
 * blank line still yields a usable title.
 *
 * @param {string} text - Auction body, possibly containing HTML.
 * @returns {string} Plain-text title (may be an empty string for empty input).
 */
export function deriveTitle(text) {
    if (!text) return '';
    for (const line of text.split('\n')) {
        const stripped = stripHtml(line);
        if (stripped) return stripped;
    }
    return '';
}

/**
 * Removes every auction status hashtag (#активний / #завершений) from a post
 * text, along with the blank lines a removed standalone tag line leaves behind.
 *
 * Older builds could leave a stray tag on its own line in full_text; stripping
 * unconditionally makes tag handling idempotent and heals those rows.
 *
 * @param {string} text - Post text.
 * @returns {string} Text without status hashtags.
 */
export function stripStatusTags(text) {
    if (!text) return text || '';
    let out = text;
    for (const tag of [t('parse.status.active'), t('parse.status.finished')]) {
        out = out.split(tag).join('');
    }
    return out
        .replace(/[ \t]+$/gm, '')   // trailing space left where a tag was removed
        .replace(/\n{3,}/g, '\n\n') // blank line left by a removed tag-only line
        .trim();
}

/**
 * Rewrites a post text so the header carries exactly one status hashtag.
 *
 * Every existing tag is dropped first, so calling this repeatedly (close →
 * restart → close) can never accumulate tags. Posts without a header get no
 * tag, matching buildAuctionText — except for a post that already carries a
 * tag, which is retagged in place (see below).
 *
 * @param {string} text - Post text.
 * @param {'active'|'finished'} status - Status to tag the header with.
 * @returns {string} Text with a single status hashtag on the header line.
 */
export function setStatusTag(text, status) {
    if (!text) return text || '';
    const tag = t(`parse.status.${status}`);
    const hadTag = text.includes(t('parse.status.active')) || text.includes(t('parse.status.finished'));
    const cleaned = stripStatusTags(text);
    if (!cleaned) return cleaned;

    const header = sanitizeHtml(q.getSetting.get('AUCTION_HEADER')?.value || t('parse.defaults.header'));
    if (header && cleaned.startsWith(header)) {
        return `${header} ${tag}${cleaned.slice(header.length)}`;
    }

    // The header setting no longer matches this post — typically because an admin
    // edited AUCTION_HEADER after the post went out. Returning `cleaned` here would
    // strip the tag the post already had and add nothing back, so a closing auction
    // would lose #активний without ever gaining #завершений. Retag the first line
    // instead; posts that never had a tag still get none.
    if (!hadTag) return cleaned;
    const nl = cleaned.indexOf('\n');
    const firstLine = nl === -1 ? cleaned : cleaned.slice(0, nl);
    const rest = nl === -1 ? '' : cleaned.slice(nl);
    return `${firstLine.trimEnd()} ${tag}${rest}`;
}

/**
 * Constructs the auction post text based on the provided data and settings.
 *
 * @param {Object} data - Auction data (full_text, min_bid, step, end_at, user_id, admin_poster, is_continuous, continuous_minutes).
 * @param {boolean} includeUserLabel - Whether to include the subscriber / admin label.
 * @param {boolean} includeSettings - Whether to wrap with header/footer from settings.
 * @param {'active'|'finished'} status - Status hashtag appended to the header (bot language).
 * @returns {string} Formatted auction text.
 */
export function buildAuctionText(data, includeUserLabel = true, includeSettings = true, status = 'active') {
    const cur = getCurrency();
    let header = includeSettings ? sanitizeHtml(q.getSetting.get('AUCTION_HEADER')?.value || t('parse.defaults.header')) : '';
    // Tag the header with the auction status (#активний / #завершений), flipped to
    // #завершений when the auction closes. See closeAuction in scheduler.js.
    if (header) header += ` ${t(`parse.status.${status}`)}`;
    const minBidText = sanitizeHtml(q.getSetting.get('AUCTION_MIN_BID_TEXT')?.value || t('parse.defaults.min_bid'));
    const bidStepText = sanitizeHtml(q.getSetting.get('AUCTION_BID_STEP_TEXT')?.value || t('parse.defaults.bid_step'));
    const endDateText = sanitizeHtml(q.getSetting.get('AUCTION_END_DATE_TEXT')?.value || t('parse.defaults.end_date'));
    const typeText = sanitizeHtml(q.getSetting.get('AUCTION_TYPE_TEXT')?.value || t('parse.defaults.auction_type'));
    const footer = includeSettings ? sanitizeHtml(q.getSetting.get('AUCTION_FOOTER')?.value || t('parse.defaults.footer')) : '';

    // Whether the auction closes at a fixed time or keeps extending on late bids
    // (see placeBidTransaction in services/db.js). Bidders can't tell the two
    // apart from the end time alone, so the post spells it out.
    const contMinutes = data.continuous_minutes || parseInt(q.getSetting.get('CONTINUOUS_MINUTES')?.value || '5', 10);
    const typeLine = data.is_continuous
        ? `${typeText}: <b>${t('parse.type.continuous')}</b> — ${t('parse.type.continuous_note', { min: contMinutes })}`
        : `${typeText}: <b>${t('parse.type.fixed')}</b> — ${t('parse.type.fixed_note')}`;

    const formattedEnd = formatInTimeZone(new Date(data.end_at), TZ, 'dd.MM о HH:mm');

    let userLabel = '';
    if (includeUserLabel && data.user_id) {
        const count = q.countApprovedAuctionsByUser.get(data.user_id).count;
        const user = formatPosterLink(data);
        const key = count >= 5 ? 'lot_from_verified_subscriber' : 'lot_from_subscriber';
        userLabel = t(`admin.kb.${key}`, { user }) + '\n\n';
    } else if (includeUserLabel && data.admin_poster) {
        userLabel = t('admin.kb.lot_from_admin', { user: formatPosterLink(data.admin_poster) }) + '\n\n';
    }

    let text = '';
    if (header) text += `${header}\n\n`;
    text += `${sanitizeHtml(data.full_text)}\n\n${userLabel}` +
        `${minBidText}: <b>${data.min_bid} ${cur}</b>\n` +
        `${bidStepText}: <b>${data.step} ${cur}</b>\n` +
        `${endDateText}: <b>${formattedEnd}</b>\n` +
        `${typeLine}\n\n`;

    if (footer) text += `${footer}`;

    return text.trim();
}

/**
 * Truncates a caption to fit within the character limit (default 1024,
 * Telegram's photo caption limit), while attempting to preserve HTML tags.
 *
 * Note: the user-facing description is already capped at 500 chars on input
 * (see TITLE step in handlers/user/post.js). This limit only acts as a safety
 * net for the fully assembled post (header + description + bid info + footer)
 * so that footer/header text is never cut.
 *
 * @param {string} caption - The caption to truncate.
 * @param {number} [limit=1024] - Character limit.
 * @returns {string} Truncated caption.
 */
export function truncateCaption(caption, limit = 1024) {
    if (!caption || caption.length <= limit) return caption;

    // A very simple approach: truncate the string and then close any unclosed tags.
    // This isn't perfect but covers common cases for this bot.
    let truncated = caption.substring(0, limit - 3);
    
    // Basic fix for split HTML tags at the end of truncation
    const lastOpen = truncated.lastIndexOf('<');
    const lastClose = truncated.lastIndexOf('>');
    if (lastOpen > lastClose) {
        truncated = truncated.substring(0, lastOpen);
    }

    truncated += '...';

    // List of tags we care about (based on sanitizeHtml)
    const tags = ['b', 'strong', 'i', 'em', 'u', 'ins', 's', 'strike', 'del', 'a', 'code', 'pre'];
    const stack = [];
    
    // Simple regex to find all tags
    const tagRegex = /<(\/?)([a-z1-6]+)([^>]*)>/gi;
    let match;
    while ((match = tagRegex.exec(truncated)) !== null) {
        const isClosing = !!match[1];
        const tagName = match[2].toLowerCase();
        
        if (isClosing) {
            if (stack.length > 0 && stack[stack.length - 1] === tagName) {
                stack.pop();
            }
        } else {
            stack.push(tagName);
        }
    }

    // Close remaining tags in reverse order
    while (stack.length > 0) {
        truncated += `</${stack.pop()}>`;
    }

    return truncated;
}

/**
 * Sends a media group (gallery) as a reply to a main message.
 * 
 * @param {TelegramBot} bot - Telegram bot instance.
 * @param {number|string} chatId - Chat ID to send to.
 * @param {string[]} photoIds - Array of photo file IDs.
 * @param {number} replyToId - Message ID to reply to.
 * @returns {Promise<Array<{message_id: number}>>} The sent gallery messages (empty if nothing sent).
 */
export async function sendAuctionGallery(bot, chatId, photoIds, replyToId) {
    if (!photoIds || photoIds.length <= 1) return [];

    const media = photoIds.slice(1).map(id => ({
        type: 'photo',
        media: id
    }));

    return await bot.sendMediaGroup(chatId, media, {
        reply_parameters: { message_id: replyToId }
    });
}

/**
 * Splits a stored comma-separated file_id list into an array.
 *
 * @param {string|null|undefined} value - Raw column value.
 * @returns {string[]} File ids, empty when nothing is stored.
 */
export function parsePhotoIds(value) {
    if (!value) return [];
    return String(value).split(',').map(id => id.trim()).filter(Boolean);
}

/**
 * Sends a message that may carry photos. With no photos it is a plain
 * sendMessage; with photos the text becomes the caption of the first one (so
 * any inline keyboard stays attached to the message the text is on) and the
 * rest follow as a gallery replying to it.
 *
 * Telegram caps captions at 1024 characters, so text longer than that is sent
 * as its own message (keeping the keyboard) and all photos follow as a reply
 * to it instead of the text being cut.
 *
 * A failure to send the photos after the text is logged rather than thrown:
 * the text and the keyboard already made it, and losing the photos must not
 * look like the whole delivery failed.
 *
 * @param {TelegramBot} bot - Telegram bot instance.
 * @param {number|string} chatId - Chat to send to.
 * @param {string} text - Message text (HTML), truncated to the 4096 message limit.
 * @param {string[]} [photoIds] - Photo file ids.
 * @param {Object} [options] - Extra options merged into the send call (e.g. reply_markup).
 * @returns {Promise<Object>} The sent message carrying the text.
 */
export async function sendMessageWithPhotos(bot, chatId, text, photoIds = [], options = {}) {
    const ids = (photoIds || []).filter(Boolean);
    if (ids.length === 0 || text.length > CAPTION_LIMIT) {
        const sent = await bot.sendMessage(chatId, truncateCaption(text, MESSAGE_LIMIT), { parse_mode: 'HTML', ...options });
        if (ids.length) {
            await sendPhotosAsReply(bot, chatId, ids, sent.message_id)
                .catch(e => console.error(`Failed to send photos to ${chatId}:`, e.message));
        }
        return sent;
    }

    const sent = await bot.sendPhoto(chatId, ids[0], {
        caption: text,
        parse_mode: 'HTML',
        ...options
    });

    if (ids.length > 1) {
        await sendAuctionGallery(bot, chatId, ids, sent.message_id)
            .catch(e => console.error(`Failed to send photo gallery to ${chatId}:`, e.message));
    }

    return sent;
}

const CAPTION_LIMIT = 1024;
const MESSAGE_LIMIT = 4096;

/**
 * Sends photos as a reply to a message: a single photo on its own, several as
 * one media group.
 *
 * @param {TelegramBot} bot - Telegram bot instance.
 * @param {number|string} chatId - Chat to send to.
 * @param {string[]} photoIds - Photo file ids (at least one).
 * @param {number} replyToId - Message ID to reply to.
 * @returns {Promise<Object|Object[]>} The sent message(s).
 */
function sendPhotosAsReply(bot, chatId, photoIds, replyToId) {
    const reply_parameters = { message_id: replyToId };
    if (photoIds.length === 1) {
        return bot.sendPhoto(chatId, photoIds[0], { reply_parameters });
    }
    return bot.sendMediaGroup(chatId, photoIds.map(id => ({ type: 'photo', media: id })), { reply_parameters });
}

/**
 * End time of a pending (user-submitted) auction if it were approved at `now`:
 * the picked number of days counted from approval, at the picked hour.
 * Submissions stored before the duration was kept fall back to their fixed
 * end_at.
 *
 * @param {Object} p - pending_auctions row.
 * @param {Date} [now] - Approval moment.
 * @returns {Date} End time.
 */
export function pendingEndAt(p, now = new Date()) {
    if (p.duration_days == null || p.end_hour == null) return new Date(p.end_at);
    return set(addDays(now, p.duration_days), { hours: p.end_hour, minutes: 0, seconds: 0, milliseconds: 0 });
}

/**
 * Calculates the default end date for an auction.
 * 
 * @returns {Date} Default end date.
 */
export function getDefaultEndDate() {
    const defDays = parseInt(q.getSetting.get('DEFAULT_END_DAYS')?.value || '5');
    const defTime = q.getSetting.get('DEFAULT_END_TIME')?.value || '21:00';
    
    let defDate = addDays(new Date(), defDays);
    const [hours, minutes] = defTime.split(':').map(Number);
    defDate = set(defDate, { hours, minutes, seconds: 0, milliseconds: 0 });
    
    return defDate;
}

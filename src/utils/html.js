/**
 * Dependency-free HTML helpers for Telegram's `parse_mode: 'HTML'`.
 *
 * Kept apart from utils.js (which opens the database on import) so they can be
 * unit-tested on their own.
 */

/** Tags Telegram accepts, after mapping the synonyms below. */
const SUPPORTED_TAGS = ['b', 'i', 'u', 's', 'a', 'code', 'pre'];

/** Common HTML synonyms mapped onto the tag Telegram understands. */
const TAG_ALIASES = { strong: 'b', em: 'i', ins: 'u', strike: 's', del: 's' };

/**
 * Real HTML (or Telegram) elements that are dropped with their text kept —
 * what pasted or AI-generated HTML tends to contain. Anything not in this list
 * or SUPPORTED_TAGS ("<maybe>", "<think>") is the user's text and is escaped.
 */
const DROPPED_TAGS = new Set([
    'span', 'font', 'small', 'big', 'mark', 'sub', 'sup', 'center', 'section', 'article',
    'header', 'footer', 'main', 'nav', 'aside', 'ul', 'ol', 'dl', 'dt', 'dd', 'h1', 'h2',
    'h3', 'h4', 'h5', 'h6', 'hr', 'img', 'table', 'thead', 'tbody', 'tfoot', 'tr', 'td',
    'th', 'blockquote', 'q', 'cite', 'abbr', 'kbd', 'samp', 'var', 'tt', 'html', 'body',
    'head', 'meta', 'style', 'script', 'tg-spoiler', 'tg-emoji'
]);

/** Tags inside which Telegram allows no other formatting. */
const LITERAL_TAGS = ['code', 'pre'];

/**
 * Something shaped like a tag: a letter-led name (hyphens allowed, as in
 * <tg-spoiler>), then optional attributes. "<3", "<500" or "< 5" never match.
 */
const TAG_RE = /<(\/?)([a-z][a-z0-9-]*)((?:\s[^<>]*)?)>/gi;

/**
 * Attributes as real HTML writes them: name="value" / name='value' pairs only.
 * "<i think it's mint>" or "<b 500>" fail this and are kept as text.
 */
const HTML_ATTRS_RE = /^(?:\s+[a-z-]+\s*=\s*(?:"[^"]*"|'[^']*'))*\s*\/?$/i;

/** An entity Telegram understands: named (&amp; …), decimal or hex. */
const ENTITY_RE = /^&(?:lt|gt|amp|quot|#\d+|#x[0-9a-f]+);/i;

/**
 * Escapes the text between tags: every `<` and `>`, and every `&` that does not
 * already start an entity, so already-escaped text comes out unchanged.
 *
 * @param {string} text - Plain text segment.
 * @returns {string} Text safe to put into a Telegram HTML message.
 */
export function escapeTextSegment(text) {
    let out = '';
    for (let i = 0; i < text.length; i++) {
        const ch = text[i];
        if (ch === '<') out += '&lt;';
        else if (ch === '>') out += '&gt;';
        else if (ch === '&') out += ENTITY_RE.test(text.slice(i)) ? '&' : '&amp;';
        else out += ch;
    }
    return out;
}

/**
 * Sanitizes a string containing HTML so Telegram accepts it.
 *
 * - <p>, <div>, <br>, <li> become newlines; other known HTML tags are dropped
 *   with their content kept.
 * - Supported tags (<b>, <i>, <u>, <s>, <a href>, <code>, <pre> and their usual
 *   synonyms) are kept, but only when properly nested: a stray closing tag is
 *   dropped, tags still open at the end are closed, and nothing is nested
 *   inside <code>/<pre> (Telegram forbids it).
 * - Everything else — "<3", "Ціна <500", "Tom & Jerry", "<i think>" — is
 *   escaped instead of being passed through raw, which made Telegram reject the
 *   whole message.
 *
 * Idempotent: running it on its own output returns the same string, so text
 * stored after sanitizing can safely be sanitized again when it is rendered.
 *
 * @param {string} html - User or admin supplied text, possibly with HTML.
 * @returns {string} Sanitized string.
 */
export function sanitizeHtml(html) {
    if (!html) return '';

    const text = html
        .replace(/<(p|div|br|li)((?:\s[^<>]*)?)\/?>/gi, (m, tag, attrs) => HTML_ATTRS_RE.test(attrs) ? '\n' : m)
        .replace(/<\/(p|div|li)>/gi, '');

    const stack = [];
    let out = '';
    let last = 0;
    let match;
    TAG_RE.lastIndex = 0;
    while ((match = TAG_RE.exec(text)) !== null) {
        const [whole, closingSlash, rawName, attributes] = match;
        const lower = rawName.toLowerCase();
        const name = TAG_ALIASES[lower] || lower;
        const known = SUPPORTED_TAGS.includes(name) || DROPPED_TAGS.has(name);
        // Not a tag after all — leave it in the text, to be escaped below.
        if (!known || !HTML_ATTRS_RE.test(attributes) || (closingSlash && attributes.trim())) continue;

        out += escapeTextSegment(text.slice(last, match.index));
        last = match.index + whole.length;
        if (!SUPPORTED_TAGS.includes(name)) continue;

        const inLiteral = stack.some(tag => LITERAL_TAGS.includes(tag));

        if (closingSlash) {
            // Only close what is open, innermost first. Anything else would be
            // an unbalanced tag Telegram refuses.
            const idx = stack.lastIndexOf(name);
            if (idx === -1) continue;
            if (inLiteral && !LITERAL_TAGS.includes(name)) continue;
            while (stack.length > idx) out += `</${stack.pop()}>`;
            continue;
        }

        // Inside <code>/<pre> only <code> directly in <pre> is allowed.
        if (inLiteral && !(name === 'code' && stack[stack.length - 1] === 'pre')) continue;

        if (name === 'a') {
            // Links don't nest, and an <a> without a usable href is dropped
            // (its text stays; its closing tag finds nothing open and goes too).
            const href = attributes.match(/href\s*=\s*["']([^"']*)["']/i)?.[1];
            if (!href || stack.includes('a')) continue;
            out += `<a href="${escapeTextSegment(href).replace(/"/g, '&quot;')}">`;
        } else {
            out += `<${name}>`;
        }
        stack.push(name);
    }
    out += escapeTextSegment(text.slice(last));
    while (stack.length) out += `</${stack.pop()}>`;

    // Cleanup multiple consecutive newlines and leading/trailing whitespace
    return out.replace(/\n{3,}/g, '\n\n').trim();
}

/** Matches any tag in already-sanitized HTML. */
const ANY_TAG_RE = /<\/?[a-z][a-z0-9-]*(?:\s[^<>]*)?\/?>/gi;

/**
 * Strips all HTML tags, leaving the text Telegram would display, with
 * whitespace collapsed. Entities are kept as they are, so the result can still
 * be embedded into another HTML message.
 *
 * @param {string} html - String possibly containing HTML tags.
 * @returns {string} Plain text with tags removed.
 */
export function stripHtml(html) {
    if (!html) return '';
    return html
        .replace(ANY_TAG_RE, '')
        .replace(/\s+/g, ' ')
        .trim();
}

/**
 * Makes a lot title safe to embed in an HTML message: tags removed, stray
 * `<`, `>` and `&` escaped. Like sanitizeHtml, running it twice changes nothing.
 *
 * @param {string} title - Raw or already safe title.
 * @returns {string} Title as it is stored.
 */
export function safeTitle(title) {
    return stripHtml(sanitizeHtml(title));
}

const NAMED_ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };

/**
 * Turns entities back into the characters they stand for, for places that show
 * text without HTML parsing: button labels, popups, keyword matching, the
 * website's JSON.
 *
 * @param {string} text - Text with HTML entities.
 * @returns {string} Plain text.
 */
export function decodeEntities(text) {
    if (!text) return text || '';
    return text.replace(/&(#\d+|#x[0-9a-f]+|[a-z]+);/gi, (m, e) => {
        if (e[0] === '#') {
            const code = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
            try { return String.fromCodePoint(code); } catch { return m; }
        }
        return NAMED_ENTITIES[e.toLowerCase()] ?? m;
    });
}

/**
 * How many characters Telegram will display for an HTML string: tags don't
 * count and an entity counts as the one character it stands for. This is what
 * Telegram's own length limits (e.g. the 1024-char caption) are measured in.
 *
 * @param {string} html - Sanitized HTML.
 * @returns {number} Visible length.
 */
export function visibleLength(html) {
    if (!html) return 0;
    return decodeEntities(html.replace(ANY_TAG_RE, '')).length;
}

/**
 * Truncates sanitized HTML to `limit` visible characters (Telegram's photo
 * caption limit by default), ending in "..." and closing any tags left open.
 *
 * Counts what Telegram counts — tags are free, an entity is one character — and
 * never cuts inside a tag or an entity, either of which Telegram would reject.
 *
 * @param {string} caption - The caption to truncate.
 * @param {number} [limit=1024] - Visible character limit.
 * @returns {string} Truncated caption.
 */
export function truncateCaption(caption, limit = 1024) {
    if (!caption || visibleLength(caption) <= limit) return caption;

    const budget = limit - 3;
    const stack = [];
    let out = '';
    let visible = 0;
    let i = 0;
    while (i < caption.length && visible < budget) {
        if (caption[i] === '<') {
            const m = /^<(\/?)([a-z][a-z0-9-]*)[^<>]*>/i.exec(caption.slice(i));
            if (m) {
                const name = m[2].toLowerCase();
                if (m[1]) {
                    if (stack[stack.length - 1] === name) stack.pop();
                } else {
                    stack.push(name);
                }
                out += m[0];
                i += m[0].length;
                continue;
            }
        }
        const entity = caption[i] === '&' ? /^&(?:#\d+|#x[0-9a-f]+|[a-z]+);/i.exec(caption.slice(i)) : null;
        // Lengths are UTF-16 units, as in visibleLength; a surrogate pair
        // (most emoji) is taken whole so it is never split in half.
        const step = entity ? entity[0].length : (caption.codePointAt(i) > 0xffff ? 2 : 1);
        const chunk = caption.slice(i, i + step);
        const width = entity ? decodeEntities(chunk).length : step;
        if (visible + width > budget) break;
        out += chunk;
        i += step;
        visible += width;
    }

    out += '...';
    while (stack.length) out += `</${stack.pop()}>`;
    return out;
}

/**
 * Dependency-free parsing of what users type into the bot's wizards.
 */

/**
 * Parses a whole amount of money as people type it: plain digits, or thousands
 * grouped with a space ("1 500", "1 000 000"; also the no-break and thin spaces
 * some keyboards insert). Anything else — "1.500", "1,5", "500грн", "-5",
 * "1e3", "5 10" — is rejected rather than half-read: parseInt("1 000") is 1,
 * which put lots up at 1 ₴.
 *
 * The result can exceed Number.MAX_SAFE_INTEGER for absurdly long input;
 * callers reject that with their own "too high" message.
 *
 * @param {string} text - Raw message text.
 * @returns {number|null} The amount, or null when the text isn't one.
 */
export function parseAmount(text) {
    if (typeof text !== 'string') return null;
    const trimmed = text.trim();
    if (!/^(?:\d+|\d{1,3}(?:[ \u00a0\u202f]\d{3})+)$/.test(trimmed)) return null;
    return Number(trimmed.replace(/[ \u00a0\u202f]/g, ''));
}

/**
 * Where a view sits in a wizard, for the "Step 3 of 7" line on its prompt.
 *
 * @param {string[]} order - The wizard's steps, in order, as shown to this user
 *   (optional steps such as the category picker left out when they don't apply).
 * @param {string} view - The view being shown.
 * @param {Object<string, string>} [aliases] - Sub-views that belong to a step
 *   (e.g. the custom bid step input belongs to the bid step).
 * @returns {{n: number, total: number}|null} Null for views outside the order
 *   (confirmation, sub-prompts).
 */
export function stepPosition(order, view, aliases = {}) {
    const idx = order.indexOf(aliases[view] || view);
    if (idx === -1) return null;
    return { n: idx + 1, total: order.length };
}

import { q } from '../../services/db.js';
import { t } from '../../services/i18n.js';
import { getPrefs, QUIET_PRESETS } from '../../services/prefs.js';
import { PREF_COLUMNS } from '../../services/db.js';
import { getCategories } from '../../services/categories.js';
import { MAX_KEYWORDS, KEYWORD_MIN_LENGTH, KEYWORD_MAX_LENGTH, normalizeKeyword } from '../../services/alerts.js';
import { escapeHtml } from '../../utils/utils.js';

/**
 * Users typing a keyword to follow, with when they started. The prompt lapses
 * so a forgotten one doesn't swallow later, unrelated messages.
 * @type {Map<number, number>}
 */
const keywordSessions = new Map();
const KEYWORD_WINDOW_MS = 10 * 60 * 1000;

/** The on/off settings, in screen order: [callback key, user_prefs column]. */
const TOGGLES = PREF_COLUMNS.map(col => [col, col]);

const pad = (h) => String(h).padStart(2, '0');
const formatWindow = (start, end) => `${pad(start)}:00–${pad(end)}:00`;

function buildPrefsScreen(userId) {
    const prefs = getPrefs(userId);
    const quiet = prefs.quiet_start === null
        ? t('prefs.quiet_off')
        : formatWindow(prefs.quiet_start, prefs.quiet_end);
    const text = t('prefs.header', { quiet });

    const rows = TOGGLES.map(([key, col]) => [{
        text: `${prefs[col] ? '✅' : '❌'} ${t(`prefs.kb.${key}`)}`,
        callback_data: `pref_t:${key}`
    }]);
    rows.push(QUIET_PRESETS.map(([start, end], i) => ({
        text: `${prefs.quiet_start === start && prefs.quiet_end === end ? '🔘 ' : ''}🌙 ${pad(start)}–${pad(end)}`,
        callback_data: `pref_q:${i}`
    })));
    rows.push([{
        text: `${prefs.quiet_start === null ? '🔘 ' : ''}${t('prefs.kb.quiet_off')}`,
        callback_data: 'pref_q:off'
    }]);
    rows.push([{ text: t('prefs.kb.alerts_setup'), callback_data: 'menu_alerts', style: 'primary' }]);
    return { text, reply_markup: { inline_keyboard: rows } };
}

function buildAlertsScreen(userId) {
    const categories = getCategories();
    const followed = new Set(q.getAlertCategories.all(userId).map(r => r.category));
    const keywords = q.getAlertKeywords.all(userId).map(r => r.keyword);

    let text = t('alerts.header');
    if (!getPrefs(userId).alerts) text += '\n\n' + t('alerts.disabled_warning');
    text += '\n\n' + (keywords.length
        ? t('alerts.keywords_line', { keywords: keywords.map(k => `<code>${escapeHtml(k)}</code>`).join(', ') })
        : t('alerts.no_keywords'));

    const rows = [];
    if (categories.length > 0) {
        // Buttons carry the category's index: names can outgrow callback_data.
        for (let i = 0; i < categories.length; i += 2) {
            rows.push(categories.slice(i, i + 2).map((name, j) => ({
                text: `${followed.has(name) ? '✅' : '▫️'} ${name}`,
                callback_data: `al_c:${i + j}`
            })));
        }
    }
    keywords.forEach((keyword, i) => rows.push([{ text: `🗑 ${keyword}`, callback_data: `al_kd:${i}` }]));
    if (keywords.length < MAX_KEYWORDS) {
        rows.push([{ text: t('alerts.kb.add_keyword'), callback_data: 'al_ka', style: 'success' }]);
    }
    rows.push([{ text: t('alerts.kb.settings'), callback_data: 'menu_prefs' }]);
    return { text, reply_markup: { inline_keyboard: rows } };
}

/**
 * Shows a screen by editing the message a button was pressed on, or as a new
 * message when there is none (a command) or it can't be edited (a photo card).
 */
async function showScreen(bot, chatId, screen, message) {
    const opts = { parse_mode: 'HTML', reply_markup: screen.reply_markup, link_preview_options: { is_disabled: true } };
    if (message && !message.photo) {
        try {
            await bot.editMessageText(screen.text, { chat_id: chatId, message_id: message.message_id, ...opts });
            return;
        } catch (err) {
            if (err.message?.includes('message is not modified')) return;
        }
    }
    await bot.sendMessage(chatId, screen.text, opts);
}

/**
 * Opens the alerts screen as a new message: the website's "notify me" button
 * (t.me/<bot>?start=alerts) on sold items and finished lots.
 *
 * @param {TelegramBot} bot - Telegram bot instance.
 * @param {number} chatId - Private chat to show it in.
 * @param {number} userId - User whose alerts to show.
 */
export async function showAlertsScreen(bot, chatId, userId) {
    await showScreen(bot, chatId, buildAlertsScreen(userId));
}

/**
 * Registers /notifications (notification settings and quiet hours) and /alerts
 * (new-lot alerts by category and keyword).
 *
 * @param {TelegramBot} bot - Telegram bot instance.
 */
export function registerPrefsHandlers(bot) {
    bot.onText(/^\/notifications$/, async (msg) => {
        if (msg.chat.type !== 'private') return;
        await showScreen(bot, msg.chat.id, buildPrefsScreen(msg.from.id));
    });
    bot.onText(/^\/alerts$/, async (msg) => {
        if (msg.chat.type !== 'private') return;
        await showScreen(bot, msg.chat.id, buildAlertsScreen(msg.from.id));
    });

    bot.on('callback_query', async (query) => {
        const { data, message, from } = query;
        if (!data || !message) return;
        const chatId = message.chat.id;
        const userId = from.id;

        if (data === 'menu_prefs') {
            await bot.answerCallbackQuery(query.id).catch(() => {});
            return showScreen(bot, chatId, buildPrefsScreen(userId), message);
        }
        if (data === 'menu_alerts') {
            await bot.answerCallbackQuery(query.id).catch(() => {});
            return showScreen(bot, chatId, buildAlertsScreen(userId), message);
        }

        const toggleMatch = data.match(/^pref_t:(\w+)$/);
        if (toggleMatch) {
            const col = TOGGLES.find(([key]) => key === toggleMatch[1])?.[1];
            if (!col) return bot.answerCallbackQuery(query.id).catch(() => {});
            q.ensureUserPrefs.run(userId);
            q.togglePref[col].run(userId);
            await bot.answerCallbackQuery(query.id).catch(() => {});
            return showScreen(bot, chatId, buildPrefsScreen(userId), message);
        }

        const quietMatch = data.match(/^pref_q:(off|\d+)$/);
        if (quietMatch) {
            const preset = quietMatch[1] === 'off' ? null : QUIET_PRESETS[Number(quietMatch[1])];
            if (quietMatch[1] !== 'off' && !preset) return bot.answerCallbackQuery(query.id).catch(() => {});
            q.ensureUserPrefs.run(userId);
            q.setQuietHours.run(preset?.[0] ?? null, preset?.[1] ?? null, userId);
            await bot.answerCallbackQuery(query.id, {
                text: preset ? t('prefs.quiet_set', { window: formatWindow(preset[0], preset[1]) }) : t('prefs.quiet_cleared')
            }).catch(() => {});
            return showScreen(bot, chatId, buildPrefsScreen(userId), message);
        }

        const catMatch = data.match(/^al_c:(\d+)$/);
        if (catMatch) {
            // Resolved against the live list: if the admin edited it since the
            // screen was drawn, the redraw below shows what was actually toggled.
            const name = getCategories()[Number(catMatch[1])];
            if (name) {
                const followed = q.getAlertCategories.all(userId).some(r => r.category === name);
                if (followed) q.removeAlertCategory.run(userId, name);
                else q.addAlertCategory.run(userId, name);
            }
            await bot.answerCallbackQuery(query.id).catch(() => {});
            return showScreen(bot, chatId, buildAlertsScreen(userId), message);
        }

        const delMatch = data.match(/^al_kd:(\d+)$/);
        if (delMatch) {
            const keyword = q.getAlertKeywords.all(userId)[Number(delMatch[1])]?.keyword;
            if (keyword) q.removeAlertKeyword.run(userId, keyword);
            await bot.answerCallbackQuery(query.id).catch(() => {});
            return showScreen(bot, chatId, buildAlertsScreen(userId), message);
        }

        if (data === 'al_ka') {
            await bot.answerCallbackQuery(query.id).catch(() => {});
            keywordSessions.set(userId, Date.now());
            await bot.sendMessage(chatId, t('alerts.keyword_prompt', { min: KEYWORD_MIN_LENGTH, max: KEYWORD_MAX_LENGTH }), {
                parse_mode: 'HTML',
                reply_markup: { inline_keyboard: [[{ text: t('common.cancel'), callback_data: 'al_ka_cancel', style: 'danger' }]] }
            });
            return;
        }

        if (data === 'al_ka_cancel') {
            keywordSessions.delete(userId);
            await bot.answerCallbackQuery(query.id).catch(() => {});
            return bot.deleteMessage(chatId, message.message_id).catch(() => {});
        }
    });
}

/**
 * Takes a keyword the user wants to follow.
 *
 * @param {TelegramBot} bot - Telegram bot instance.
 * @param {Object} msg - Message object.
 * @returns {Promise<boolean>} True if the message was handled.
 */
export async function handleAlertsInput(bot, msg) {
    const userId = msg.from.id;
    const startedAt = keywordSessions.get(userId);
    if (!startedAt) return false;
    if (Date.now() - startedAt > KEYWORD_WINDOW_MS) {
        keywordSessions.delete(userId);
        return false;
    }

    const keyword = normalizeKeyword(msg.text);
    if (keyword.length < KEYWORD_MIN_LENGTH || keyword.length > KEYWORD_MAX_LENGTH) {
        await bot.sendMessage(msg.chat.id, t('alerts.keyword_invalid', { min: KEYWORD_MIN_LENGTH, max: KEYWORD_MAX_LENGTH }), { parse_mode: 'HTML' });
        return true;
    }
    keywordSessions.delete(userId);

    if (q.countAlertKeywords.get(userId).count >= MAX_KEYWORDS) {
        await bot.sendMessage(msg.chat.id, t('alerts.keyword_limit', { max: MAX_KEYWORDS }), { parse_mode: 'HTML' });
    } else {
        q.addAlertKeyword.run(userId, keyword);
    }
    await showScreen(bot, msg.chat.id, buildAlertsScreen(userId));
    return true;
}

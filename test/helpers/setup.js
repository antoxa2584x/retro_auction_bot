/**
 * Test bootstrap. The bot's modules open `auction.sqlite3` in the working
 * directory and exit without BOT_TOKEN, both on import — so every test file
 * calls this first and only then imports bot code (dynamically).
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export function isolate() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'auction-bot-test-'));
    process.chdir(dir);
    process.env.BOT_TOKEN = process.env.BOT_TOKEN || 'test-token';
    return dir;
}

const TELEGRAM_TAGS = new Set(['b', 'strong', 'i', 'em', 'u', 'ins', 's', 'strike', 'del', 'a', 'code', 'pre', 'span', 'tg-spoiler', 'blockquote', 'tg-emoji']);

/**
 * Throws like Telegram does when `parse_mode: 'HTML'` text is malformed: a `<`
 * that doesn't open a supported tag, unbalanced tags, or a bare `&`.
 */
export function assertTelegramHtml(text) {
    const fail = (why) => { throw new Error(`ETELEGRAM: 400 Bad Request: can't parse entities: ${why}`); };
    const stack = [];
    for (let i = 0; i < text.length; i++) {
        const ch = text[i];
        if (ch === '&') {
            if (!/^&(?:lt|gt|amp|quot|#\d+|#x[0-9a-f]+);/i.test(text.slice(i))) fail(`bare & at ${i}`);
        } else if (ch === '<') {
            const m = /^<(\/?)([a-z][a-z0-9-]*)((?:\s[^<>]*)?)>/i.exec(text.slice(i));
            if (!m || !TELEGRAM_TAGS.has(m[2].toLowerCase())) fail(`unsupported start tag at ${i}`);
            const name = m[2].toLowerCase();
            if (m[1]) {
                if (stack.pop() !== name) fail(`unmatched end tag ${name}`);
            } else {
                stack.push(name);
            }
            i += m[0].length - 1;
        } else if (ch === '>') {
            fail(`bare > at ${i}`);
        }
    }
    if (stack.length) fail(`unclosed tag ${stack[stack.length - 1]}`);
}

/**
 * Just enough of node-telegram-bot-api to drive handlers: records every call,
 * validates HTML the way Telegram would, and lets tests fire callback queries.
 */
export function makeFakeBot() {
    let nextId = 1000;
    const calls = [];
    const listeners = {};
    const send = (method) => async (chatId, payload, opts = {}) => {
        const text = method === 'sendPhoto' ? opts.caption : payload;
        if (opts.parse_mode === 'HTML' && text) assertTelegramHtml(text);
        calls.push({ method, chatId, text, payload, opts });
        return { message_id: nextId++, chat: { id: chatId } };
    };
    const record = (method) => async (...args) => { calls.push({ method, args }); return true; };
    return {
        calls,
        sent: (chatId) => calls.filter(c => (c.method === 'sendMessage' || c.method === 'sendPhoto') && c.chatId === chatId),
        sendMessage: send('sendMessage'),
        sendPhoto: send('sendPhoto'),
        sendMediaGroup: async () => [],
        editMessageReplyMarkup: record('editMessageReplyMarkup'),
        editMessageCaption: async (caption, opts) => { assertTelegramHtml(caption); calls.push({ method: 'editMessageCaption', text: caption, opts }); return true; },
        editMessageText: async (text, opts) => { assertTelegramHtml(text); calls.push({ method: 'editMessageText', text, opts }); return true; },
        sendRichMessage: async (chatId, richMessage, opts = {}) => {
            calls.push({ method: 'sendRichMessage', chatId, richMessage, opts });
            return { message_id: nextId++, chat: { id: chatId }, rich_message: { blocks: [] } };
        },
        editRichMessage: async (richMessage, opts) => { calls.push({ method: 'editRichMessage', richMessage, opts }); return true; },
        answerCallbackQuery: record('answerCallbackQuery'),
        deleteMessage: record('deleteMessage'),
        on(event, fn) { (listeners[event] ||= []).push(fn); },
        async click(from, chatId, data) {
            const query = { id: String(nextId++), data, from, message: { chat: { id: chatId }, message_id: nextId++ } };
            for (const fn of listeners.callback_query || []) await fn(query);
        }
    };
}

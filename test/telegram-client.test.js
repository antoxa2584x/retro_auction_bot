import { test } from 'node:test';
import assert from 'node:assert/strict';
import { TelegramApiError, InputFile } from 'node-telegram-bot-api';
import { TelegramClient } from '../src/services/telegram.js';

function clientWith(handler) {
    const bot = new TelegramClient('test-token');
    const calls = [];
    bot.api.request = async (method, params) => {
        calls.push({ method, params });
        return handler ? handler(method, params) : true;
    };
    return { bot, calls };
}

test('v1-style calls become one params object', async () => {
    const { bot, calls } = clientWith();
    await bot.sendMessage(1, 'hi', { parse_mode: 'HTML', reply_markup: '{"inline_keyboard":[]}' });
    await bot.editMessageReplyMarkup({ inline_keyboard: [] }, { chat_id: 1, message_id: 2 });
    await bot.answerCallbackQuery('q1', { text: 'ok' });
    await bot.deleteMessage(1, 2);
    assert.deepEqual(calls, [
        { method: 'sendMessage', params: { parse_mode: 'HTML', reply_markup: { inline_keyboard: [] }, chat_id: 1, text: 'hi' } },
        { method: 'editMessageReplyMarkup', params: { chat_id: 1, message_id: 2, reply_markup: { inline_keyboard: [] } } },
        { method: 'answerCallbackQuery', params: { text: 'ok', callback_query_id: 'q1' } },
        { method: 'deleteMessage', params: { chat_id: 1, message_id: 2 } },
    ]);
});

test('uploaded bytes are wrapped, file_ids are not', async () => {
    const { bot, calls } = clientWith();
    await bot.sendPhoto(1, Buffer.from('jpeg'), { caption: 'c' }, { filename: 'w.jpg', contentType: 'image/jpeg' });
    await bot.sendPhoto(1, 'AgACfileid', { caption: 'c' });
    assert.ok(calls[0].params.photo instanceof InputFile);
    assert.equal(calls[0].params.photo.meta.filename, 'w.jpg');
    assert.equal(calls[1].params.photo, 'AgACfileid');
});

test('Telegram errors keep the v1 shape handlers match on', async () => {
    const { bot } = clientWith(() => { throw new TelegramApiError(429, 'Too Many Requests: retry after 7', { retry_after: 7 }); });
    const err = await bot.sendMessage(1, 'x').catch(e => e);
    assert.equal(err.message, 'ETELEGRAM: 429 Too Many Requests: retry after 7');
    assert.equal(err.code, 'ETELEGRAM');
    assert.equal(err.response.status, 429);
    assert.equal(err.response.body.parameters.retry_after, 7);
});

test('updates reach on(), onText() and reply listeners', () => {
    const { bot } = clientWith();
    const seen = [];
    bot.on('message', m => seen.push(['message', m.text]));
    bot.on('callback_query', q => seen.push(['callback', q.data]));
    bot.onText(/^\/start(?:\s+(.+))?$/, (m, match) => seen.push(['start', match[1]]));
    const id = bot.onReplyToMessage(5, 42, m => seen.push(['reply', m.text]));

    bot.processUpdate({ update_id: 1, message: { chat: { id: 5 }, text: '/start bid_1_2' } });
    bot.processUpdate({ update_id: 2, callback_query: { id: 'q', data: 'info' } });
    bot.processUpdate({ update_id: 3, message: { chat: { id: 5 }, text: '100', reply_to_message: { message_id: 42 } } });
    bot.removeReplyListener(id);
    bot.processUpdate({ update_id: 4, message: { chat: { id: 5 }, text: '200', reply_to_message: { message_id: 42 } } });

    assert.deepEqual(seen, [
        ['message', '/start bid_1_2'], ['start', 'bid_1_2'],
        ['callback', 'info'],
        ['message', '100'], ['reply', '100'],
        ['message', '200'],
    ]);
});

test('rich messages are sent and edited through the new methods', async () => {
    const { bot, calls } = clientWith();
    await bot.sendRichMessage(1, { html: '<p>x</p>' });
    await bot.editRichMessage({ html: '<p>y</p>' }, { chat_id: 1, message_id: 2 });
    assert.deepEqual(calls, [
        { method: 'sendRichMessage', params: { chat_id: 1, rich_message: { html: '<p>x</p>' } } },
        { method: 'editMessageText', params: { chat_id: 1, message_id: 2, rich_message: { html: '<p>y</p>' } } },
    ]);
});

test('a listener that throws does not break dispatch of the next update', () => {
    const { bot } = clientWith();
    const seen = [];
    bot.on('message', (m) => { if (m.text === 'bad') throw new Error('boom'); seen.push(m.text); });
    const origError = console.error;
    console.error = () => {};
    try {
        bot.processUpdate({ update_id: 1, message: { chat: { id: 1 }, text: 'bad' } });
        bot.processUpdate({ update_id: 2, message: { chat: { id: 1 }, text: 'good' } });
    } finally {
        console.error = origError;
    }
    assert.deepEqual(seen, ['good']);
});

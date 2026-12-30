import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { isolate, makeFakeBot } from './helpers/setup.js';

isolate();
const { db, q } = await import('../src/services/db.js');
const { InputFile, TelegramApiError } = await import('node-telegram-bot-api');
const { captionToRichHtml, keyboardToRichHtml, buildRichLot, sendLotPost, editLotKeyboard, editLotText, RICH } =
    await import('../src/utils/lotPost.js');
const { closeAuction } = await import('../src/services/scheduler.js');

const CHANNEL = -100123;
let nextMsg = 10;

before(() => {
    q.initDefaults();
});

function insertLot({ kind = RICH, photos = ['A', 'B'], leader = null, ended = false } = {}) {
    const message_id = nextMsg++;
    q.insertAuction.run({
        chat_id: CHANNEL, message_id, title: 'Game Boy', full_text: '<b>Game Boy</b> #активний\n\nМінімальна ставка: <b>500</b>',
        photo_id: photos[0] || null, photo_ids: photos.length ? photos.join(',') : null, min_bid: 500, step: 50, current_price: 500,
        admin_contact: null, end_at: new Date(Date.now() + (ended ? -60_000 : 3_600_000)).toISOString(),
        is_continuous: 0, continuous_minutes: 5, creator_id: null, category: null
    });
    if (kind) q.setPostKind.run(kind, CHANNEL, message_id);
    if (leader) {
        db.prepare('UPDATE auctions SET leader_id = ?, leader_name = ?, current_price = 650 WHERE chat_id = ? AND message_id = ?')
            .run(leader, 'Winner', CHANNEL, message_id);
    }
    return message_id;
}

const kb = { inline_keyboard: [[{ text: 'Subscribe', url: 'https://t.me/bot?start=notify_1_2' }], [
    { text: '🟢 500 ₴', url: 'https://t.me/bot?start=bid_1_2&x="y"', style: 'success' },
    { text: 'Bids: <0>', callback_data: 'info:-1:2', style: 'primary' }
]] };

test('caption text keeps every line break, blank lines included', () => {
    assert.equal(captionToRichHtml('<b>Title</b>\n\nline 1\nline 2\n'), '<p><b>Title</b><br/><br/>line 1<br/>line 2</p>');
});

test('keyboard rows become in-post button rows, escaped', () => {
    const html = keyboardToRichHtml(kb);
    assert.equal(html.split('\n').length, 2);
    assert.match(html, /<tg-button type="url" url="https:\/\/t\.me\/bot\?start=bid_1_2&amp;x=&quot;y&quot;" style="success">🟢 500 ₴<\/tg-button>/);
    assert.match(html, /<tg-button type="callback_data" data="info:-1:2" style="primary">Bids: &lt;0&gt;<\/tg-button>/);
});

test('several photos go in a slideshow, one photo stands alone', () => {
    const many = buildRichLot('text', ['A', 'B', 'A']);
    assert.match(many.html, /^<tg-slideshow><img src="tg:\/\/photo\?id=p0"\/><img src="tg:\/\/photo\?id=p1"\/><\/tg-slideshow>/);
    assert.deepEqual(many.media.map(m => m.media.media), ['A', 'B'], 'duplicates dropped');

    const one = buildRichLot('text', ['A']);
    assert.doesNotMatch(one.html, /slideshow/);
    assert.match(one.html, /^<img src="tg:\/\/photo\?id=p0"\/>/);

    assert.equal(buildRichLot('text', []).media, undefined);
});

test('the watermarked upload replaces the main photo only', () => {
    const msg = buildRichLot('text', ['A', 'B'], null, Buffer.from('jpeg'));
    assert.ok(msg.media[0].media.media instanceof InputFile);
    assert.equal(msg.media[1].media.media, 'B');
});

test('new lots go out as one rich message with every photo', async () => {
    const bot = makeFakeBot();
    const sent = await sendLotPost(bot, CHANNEL, { text: '<b>Lot</b>', photoIds: ['A', 'B', 'C'] });
    assert.equal(sent.kind, RICH);
    assert.equal(sent.mainPhotoId, 'A');
    const call = bot.calls.find(c => c.method === 'sendRichMessage');
    assert.equal(call.richMessage.media.length, 3);
    assert.doesNotMatch(call.richMessage.html, /tg-button/, 'buttons come after the message_id is known');
});

test('the main photo file_id is taken from the sent rich message after an upload', async () => {
    const bot = makeFakeBot();
    bot.sendRichMessage = async (chatId) => ({
        message_id: 1, chat: { id: chatId },
        rich_message: { blocks: [{ type: 'slideshow', blocks: [{ type: 'photo', photo: [{ file_id: 'small' }, { file_id: 'big' }] }] }] }
    });
    const sent = await sendLotPost(bot, CHANNEL, { text: 'x', photoIds: ['A', 'B'], mainUpload: Buffer.from('jpeg') });
    assert.equal(sent.mainPhotoId, 'big');
});

function telegramError(code, description) {
    const e = new Error(`ETELEGRAM: ${code} ${description}`, { cause: new TelegramApiError(code, description) });
    e.response = { status: code };
    return e;
}

test('a refused rich message falls back to the classic photo post', async () => {
    const bot = makeFakeBot();
    bot.sendRichMessage = async () => { throw telegramError(400, 'Bad Request: unsupported'); };
    const sent = await sendLotPost(bot, CHANNEL, { text: '<b>Lot</b>', photoIds: ['A', 'B'] });
    assert.equal(sent.kind, null);
    assert.equal(bot.calls.filter(c => c.method === 'sendPhoto').length, 1);
});

test('a flood wait is not retried as a classic post', async () => {
    const bot = makeFakeBot();
    bot.sendRichMessage = async () => { throw telegramError(429, 'Too Many Requests'); };
    await assert.rejects(sendLotPost(bot, CHANNEL, { text: 'x', photoIds: ['A'] }));
    assert.equal(bot.calls.length, 0);
});

test('a dropped connection is not retried as a classic post: the rich one may be live', async () => {
    const bot = makeFakeBot();
    bot.sendRichMessage = async () => { throw new Error('fetch failed'); };
    await assert.rejects(sendLotPost(bot, CHANNEL, { text: 'x', photoIds: ['A'] }));
    assert.equal(bot.calls.length, 0);
});

test('rich edits of one post run in order, each with the latest stored state', async () => {
    const bot = makeFakeBot();
    const id = insertLot();
    const order = [];
    let release;
    const gate = new Promise(r => { release = r; });
    bot.editRichMessage = async (msg) => {
        order.push(msg.html);
        if (order.length === 1) await gate;
        return true;
    };
    const first = editLotKeyboard(bot, CHANNEL, id, kb);
    const second = editLotText(bot, q.getAuction.get(CHANNEL, id), 'Closed text');
    await new Promise(r => setTimeout(r, 10));
    assert.equal(order.length, 1, 'the second edit waits for the first');
    release();
    await Promise.all([first, second]);
    assert.match(order[1], /Closed text/);
    assert.match(order[1], /Bids: &lt;0&gt;/, 'buttons from the first edit are kept');
});

test('buttons this renderer cannot express are left out, long rows wrap', () => {
    const html = keyboardToRichHtml({ inline_keyboard: [[
        { text: 'copy', copy_text: { text: 'x' } },
        ...Array.from({ length: 9 }, (_, i) => ({ text: `b${i}`, callback_data: `c${i}` }))
    ]] });
    assert.doesNotMatch(html, /copy/);
    assert.equal(html.split('\n').length, 2);
    assert.match(html, /b8/);
});

test('POST_FORMAT=classic keeps the photo + caption post', async () => {
    q.setSetting.run('POST_FORMAT', 'classic');
    try {
        const bot = makeFakeBot();
        const sent = await sendLotPost(bot, CHANNEL, { text: '<b>Lot</b>', photoIds: ['A'] });
        assert.equal(sent.kind, null);
        assert.equal(bot.calls[0].method, 'sendPhoto');
    } finally {
        q.setSetting.run('POST_FORMAT', 'rich');
    }
});

test('a button change on a rich post rewrites it and remembers the buttons', async () => {
    const bot = makeFakeBot();
    const id = insertLot();
    await editLotKeyboard(bot, CHANNEL, id, kb);
    const call = bot.calls.find(c => c.method === 'editRichMessage');
    assert.deepEqual(call.opts, { chat_id: CHANNEL, message_id: id });
    assert.match(call.richMessage.html, /tg-slideshow/);
    assert.match(call.richMessage.html, /Game Boy/);
    assert.deepEqual(JSON.parse(q.getAuction.get(CHANNEL, id).post_kb), kb);
});

test('a text change on a rich post keeps the buttons it shows', async () => {
    const bot = makeFakeBot();
    const id = insertLot();
    await editLotKeyboard(bot, CHANNEL, id, kb);
    await editLotText(bot, q.getAuction.get(CHANNEL, id), 'New text');
    const last = bot.calls.filter(c => c.method === 'editRichMessage').at(-1);
    assert.match(last.richMessage.html, /New text/);
    assert.match(last.richMessage.html, /Bids: &lt;0&gt;/);
});

test('classic posts are still edited the classic way', async () => {
    const bot = makeFakeBot();
    const id = insertLot({ kind: null });
    await editLotKeyboard(bot, CHANNEL, id, kb);
    await editLotText(bot, q.getAuction.get(CHANNEL, id), 'New text', kb);
    assert.deepEqual(bot.calls.map(c => c.method), ['editMessageReplyMarkup', 'editMessageCaption']);
});

test('closing a rich lot flips its tag and shows the winner inside the post', async () => {
    const bot = makeFakeBot();
    const id = insertLot({ leader: 777, ended: true });
    await closeAuction(bot, CHANNEL, id);
    const edits = bot.calls.filter(c => c.method === 'editRichMessage');
    assert.equal(edits.length, 1, 'text and final buttons in one edit');
    assert.match(edits[0].richMessage.html, /#завершений/);
    assert.match(edits[0].richMessage.html, /🏆 650/);
    assert.equal(bot.calls.filter(c => c.method === 'editMessageReplyMarkup' || c.method === 'editMessageCaption').length, 0);
});

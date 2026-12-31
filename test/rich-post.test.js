import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { isolate, makeFakeBot } from './helpers/setup.js';

isolate();
const { db, q } = await import('../src/services/db.js');
const { InputFile, TelegramApiError } = await import('node-telegram-bot-api');
const { captionToRichHtml, keyboardToRichHtml, buildRichLot, splitTitle, splitLotBody, sendLotPost, sendBidConfirm, editBidConfirm, editLotKeyboard, editLotText, RICH } =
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
    const msg = buildRichLot('text', ['A', 'B'], null, { mainUpload: Buffer.from('jpeg') });
    assert.ok(msg.media[0].media.media instanceof InputFile);
    assert.equal(msg.media[1].media.media, 'B');
});

const LOT_TEXT = '🎮 Аукціон! #активний\n\nGame Boy &amp; Zelda\n\nКартридж у гарному стані\n\n' +
    'Лот від адміна - <a href="https://t.me/x">@x</a>\n\n' +
    '🔸 Мінімальна ставка: <b>500 грн</b>\n🔸 Крок ставки: <b>25 грн</b>\n🕘 Завершення аукціону: <b>04.01 о 21:00</b>\n' +
    '♻️ Тип аукціону: <b>з продовженням</b> — кожна ставка в останні 5 хв продовжує аукціон ще на 5 хв\n\n' +
    'Щоб зробити ставку, достатньо натиснути кнопку під цим постом';

test('the lot name becomes a heading after the post header, shown once', () => {
    const { html } = buildRichLot(LOT_TEXT, ['A', 'B'], null, { title: 'Game Boy &amp; Zelda' });
    assert.match(html, /<\/tg-slideshow>\n<p>🎮 Аукціон! #активний<\/p>\n<h3>Game Boy &amp; Zelda<\/h3>\n<p>Картридж у гарному стані<br\/><br\/>Лот від адміна/);
    assert.equal(html.match(/Game Boy/g).length, 1, 'the name is shown once');
});

test('the bid details become a table, the terms fold into details', () => {
    const { html } = buildRichLot(LOT_TEXT, ['A'], null, { title: 'Game Boy &amp; Zelda' });
    assert.match(html, /<\/a><\/p>\n<p><br\/><\/p>\n<table compact>/);
    assert.doesNotMatch(html, /<hr/, 'no divider');
    assert.match(html, /<\/table>\n<details>/, 'no blank line above the details block');
    assert.match(html, /<tr><td>🔸 Мінімальна ставка<\/td><td><b>500 грн<\/b><\/td><\/tr>/);
    assert.match(html, /<tr><td>🕘 Завершення аукціону<\/td><td><b>04.01 о 21:00<\/b><\/td><\/tr>/);
    assert.match(html, /<tr><td>♻️ Тип аукціону<\/td><td><b>з продовженням<\/b><\/td><\/tr><\/table>/, 'the type keeps only its value');
    assert.match(html, /<details><summary>ℹ️ Детальніше<\/summary><p><b>з продовженням<\/b> — кожна ставка.*?<\/p><p><br\/><\/p><p>Щоб зробити ставку.*?<\/p><\/details>/);
    assert.doesNotMatch(html, /🔸 Мінімальна ставка: /, 'no caption-style detail lines left');
});

test('the sections are read from the text as posted', () => {
    const { description, rows, notes, footer } = splitLotBody(splitTitle(LOT_TEXT, 'Game Boy &amp; Zelda').after);
    assert.equal(description, 'Картридж у гарному стані\n\nЛот від адміна - <a href="https://t.me/x">@x</a>');
    assert.deepEqual(rows.map(r => r[0]), ['🔸 Мінімальна ставка', '🔸 Крок ставки', '🕘 Завершення аукціону', '♻️ Тип аукціону']);
    assert.equal(notes.length, 1);
    assert.match(footer, /^Щоб зробити ставку/);
});

test('text without bid details keeps the plain layout', () => {
    assert.equal(splitLotBody('just a description\n\nmore'), null);
    const { html } = buildRichLot('Header\n\nName\n\njust a description', [], null, { title: 'Name' });
    assert.doesNotMatch(html, /<table|<hr|<details/);
    assert.match(html, /<p>just a description<\/p>/);
});

test('a finished lot shows what it sold for, or that nobody bid, under the name', () => {
    const sold = buildRichLot(LOT_TEXT, [], null, { title: 'Game Boy &amp; Zelda', outcome: { sold: true, price: 750 } }).html;
    assert.match(sold, /<\/h3>\n<aside>🏆 Продано за <b>750 .+?<\/b><\/aside>/);
    const unsold = buildRichLot(LOT_TEXT, [], null, { title: 'Game Boy &amp; Zelda', outcome: { sold: false } }).html;
    assert.match(unsold, /<aside>🏁 Ставок не було<\/aside>/);
    assert.doesNotMatch(buildRichLot(LOT_TEXT, [], null, { title: 'x' }).html, /<aside>/, 'running lots have no banner');
});

test('the name is matched through formatting, and only its own line goes', () => {
    const parts = splitTitle('Header\n\n<b>Game Boy</b>\nline right after\n\nrest', 'Game Boy');
    assert.deepEqual(parts, { before: 'Header', heading: '<h3>Game Boy</h3>', after: 'line right after\n\nrest' });
});

test('without a title, or when the name is not a line of its own, the text stays whole', () => {
    assert.deepEqual(splitTitle(LOT_TEXT, ''), { before: '', heading: '', after: LOT_TEXT });
    assert.deepEqual(splitTitle(LOT_TEXT, 'Something else'), { before: '', heading: '<h3>Something else</h3>', after: LOT_TEXT });
});

test('a rich edit keeps the heading, from the stored title', async () => {
    const bot = makeFakeBot();
    const id = insertLot();
    db.prepare('UPDATE auctions SET full_text=? WHERE chat_id=? AND message_id=?').run(LOT_TEXT.replace('Game Boy &amp; Zelda', 'Game Boy'), CHANNEL, id);
    await editLotKeyboard(bot, CHANNEL, id, kb);
    const call = bot.calls.find(c => c.method === 'editRichMessage');
    assert.match(call.richMessage.html, /<h3>Game Boy<\/h3>/);
    assert.equal(call.richMessage.html.match(/Game Boy/g).length, 1);
});

test('a new rich lot carries its heading', async () => {
    const bot = makeFakeBot();
    await sendLotPost(bot, CHANNEL, { text: LOT_TEXT, title: 'Game Boy &amp; Zelda', photoIds: ['A'] });
    assert.match(bot.calls[0].richMessage.html, /<h3>Game Boy &amp; Zelda<\/h3>/);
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

test('the buttons follow what is above them directly', () => {
    assert.match(buildRichLot('text', [], kb).html, /<p>text<\/p>\n<tg-button-row>/);
    assert.match(buildRichLot(LOT_TEXT, [], kb, { title: 'Game Boy &amp; Zelda' }).html, /<\/details>\n<tg-button-row>/);
});

const confirmKb = { inline_keyboard: [[{ text: '✅ 305', callback_data: 'confbid:-1:2:305', style: 'success' }]] };

test('a bid confirmation is the lot laid out with the amount, rating and buttons', async () => {
    const bot = makeFakeBot();
    const id = insertLot();
    db.prepare('UPDATE auctions SET full_text=?, title=? WHERE chat_id=? AND message_id=?').run(LOT_TEXT, 'Game Boy &amp; Zelda', CHANNEL, id);
    await sendBidConfirm(bot, 777, q.getAuction.get(CHANNEL, id), {
        banner: '💰 Ваша ставка: <b>305</b>', kb: confirmKb, note: '⭐ Рейтинг продавця: 5', classicText: 'classic'
    });
    const { chatId, richMessage } = bot.calls[0];
    assert.equal(chatId, 777);
    assert.match(richMessage.html, /<\/tg-slideshow>\n<aside>💰 Ваша ставка: <b>305<\/b><\/aside>\n<p>🎮 Аукціон!/, 'the amount right after the photos');
    assert.match(richMessage.html, /<\/details>\n<p>⭐ Рейтинг продавця: 5<\/p>\n<tg-button-row><tg-button type="callback_data" data="confbid:-1:2:305"/);
    assert.equal(richMessage.media.length, 2, 'every photo of the lot');
});

test('with rich posts off, the confirmation stays a classic photo with caption', async () => {
    q.setSetting.run('POST_FORMAT', 'classic');
    try {
        const bot = makeFakeBot();
        await sendBidConfirm(bot, 777, q.getAuction.get(CHANNEL, insertLot()), { banner: 'x', kb: confirmKb, classicText: '<b>classic</b>' });
        assert.equal(bot.calls[0].method, 'sendPhoto');
        assert.equal(bot.calls[0].opts.caption, '<b>classic</b>');
    } finally {
        q.setSetting.run('POST_FORMAT', 'rich');
    }
});

test('a confirmation is edited in the form it was sent', async () => {
    const row = q.getAuction.get(CHANNEL, insertLot());
    const rich = makeFakeBot();
    await editBidConfirm(rich, { chat: { id: 777 }, message_id: 5, rich_message: { blocks: [] } }, row, { banner: '✅ done', classicText: 'done' });
    assert.equal(rich.calls[0].method, 'editRichMessage');
    assert.match(rich.calls[0].richMessage.html, /<aside>✅ done<\/aside>/);
    assert.doesNotMatch(rich.calls[0].richMessage.html, /tg-button/, 'no buttons once the bid is in');

    const classic = makeFakeBot();
    await editBidConfirm(classic, { chat: { id: 777 }, message_id: 5, photo: [{}], caption: 'old' }, row, { banner: 'x', classicText: '✅ done' });
    assert.equal(classic.calls[0].method, 'editMessageCaption');
    assert.equal(classic.calls[0].text, '✅ done');
});

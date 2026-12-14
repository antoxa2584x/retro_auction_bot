import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { isolate, makeFakeBot } from './helpers/setup.js';

isolate();
const { db, q } = await import('../src/services/db.js');
const { registerUserPostHandlers, beginUserPost, handleUserPostInput } = await import('../src/handlers/user/post.js');

const CHAT = 4242;
const from = { id: CHAT, username: 'seller', first_name: 'Sam' };
const msg = (extra) => ({ from, chat: { id: CHAT, type: 'private' }, message_id: 1, ...extra });

before(() => {
    q.initDefaults();
    // No rules screen and no category step: the plain path through the wizard.
    db.prepare("DELETE FROM settings WHERE key IN ('RULES_LINK', 'CATEGORIES')").run();
});

test('a seller can submit a lot with "<3", "&" and "1 000" in it', async () => {
    const bot = makeFakeBot();
    registerUserPostHandlers(bot);

    await beginUserPost(bot, CHAT, from);
    const first = bot.sent(CHAT).at(-1).text;
    assert.match(first, /Крок 1 з 7|Step 1 of 7/);

    assert.equal(await handleUserPostInput(bot, msg({ photo: [{ file_id: 'small' }, { file_id: 'big' }] })), true);
    await bot.click(from, CHAT, 'user_post_continue');
    assert.match(bot.sent(CHAT).at(-1).text, /Крок 2 з 7|Step 2 of 7/);

    // Before the fix this text reached Telegram raw and the confirm step died
    // with "can't parse entities" (the fake bot throws the same way).
    await handleUserPostInput(bot, msg({ text: 'Mario Kart 8 <3\nСтан ідеальний, коробка & мануал' }));
    assert.match(bot.sent(CHAT).at(-1).text, /Крок 3 з 7|Step 3 of 7/);

    // A dotted amount is refused; a space-grouped one is read in full.
    await handleUserPostInput(bot, msg({ text: '1.000' }));
    assert.match(bot.sent(CHAT).at(-1).text, /коректне число|valid number/);
    await handleUserPostInput(bot, msg({ text: '1 000' }));
    assert.match(bot.sent(CHAT).at(-1).text, /Крок 4 з 7|Step 4 of 7/);

    await bot.click(from, CHAT, 'user_post_step:custom');
    assert.match(bot.sent(CHAT).at(-1).text, /Крок 4 з 7|Step 4 of 7/);
    await handleUserPostInput(bot, msg({ text: '100' }));
    await bot.click(from, CHAT, 'user_post_dur:3');
    await bot.click(from, CHAT, 'user_post_time:21');
    assert.match(bot.sent(CHAT).at(-1).text, /Крок 7 з 7|Step 7 of 7/);
    await bot.click(from, CHAT, 'user_post_cont:1');

    const confirm = bot.sent(CHAT).at(-1).text;
    assert.match(confirm, /Mario Kart 8 &lt;3/);
    assert.match(confirm, /1000/);
    await bot.click(from, CHAT, 'user_post_confirm');

    const [lot] = db.prepare('SELECT * FROM pending_auctions WHERE user_id = ?').all(CHAT);
    assert.equal(lot.min_bid, 1000);
    assert.equal(lot.step, 100);
    assert.equal(lot.title, 'Mario Kart 8 &lt;3');
    assert.equal(lot.full_text, 'Mario Kart 8 &lt;3\nСтан ідеальний, коробка &amp; мануал');
    assert.equal(lot.photo_ids, 'big');
});

test('the 500-character limit counts visible characters, not markup', async () => {
    const bot = makeFakeBot();
    registerUserPostHandlers(bot);
    const user = { id: CHAT + 1, username: 'other' };
    const m = (extra) => ({ from: user, chat: { id: user.id, type: 'private' }, ...extra });

    await beginUserPost(bot, user.id, user);
    await handleUserPostInput(bot, m({ photo: [{ file_id: 'p' }] }));
    await bot.click(user, user.id, 'user_post_continue');

    // 480 visible characters, but well over 500 once "<" becomes "&lt;".
    const text = 'Назва\n' + '<3 '.repeat(158);
    await handleUserPostInput(bot, m({ text }));
    assert.doesNotMatch(bot.sent(user.id).at(-1).text, /500/);

    await bot.click(user, user.id, 'user_post_back');
    await handleUserPostInput(bot, m({ text: 'x'.repeat(501) }));
    assert.match(bot.sent(user.id).at(-1).text, /501/);
});

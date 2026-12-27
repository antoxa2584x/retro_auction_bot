import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { isolate, makeFakeBot } from './helpers/setup.js';

isolate();
const { db, q } = await import('../src/services/db.js');
const { registerUserPostHandlers } = await import('../src/handlers/user/post.js');
const { registerRatingHandlers } = await import('../src/handlers/user/ratings.js');
const { registerBanHandlers } = await import('../src/handlers/admin/bans.js');

const CHANNEL = -100123;
const SELLER = 555;
const ADMIN = 1;
const WINNER = 777;

// As sanitizeHtml stores it; people should see "Tom & Jerry <3".
const TITLE = 'Tom &amp; Jerry &lt;3';

before(() => {
    q.initDefaults();
    q.insertAuction.run({
        chat_id: CHANNEL, message_id: 10, title: TITLE, full_text: TITLE,
        photo_id: null, photo_ids: null, min_bid: 500, step: 50, current_price: 500,
        admin_contact: `tg://user?id=${SELLER}`, end_at: new Date(Date.now() - 60_000).toISOString(),
        is_continuous: 0, continuous_minutes: 5, creator_id: SELLER, category: null
    });
    db.prepare("UPDATE auctions SET leader_id = ?, leader_name = 'Winner', status = 'finished'").run(WINNER);
});

/** Every text and button label the bot produced, whatever the method. */
function shown(bot) {
    return bot.calls.flatMap(c => {
        const opts = c.opts || c.args?.at(-1) || {};
        const buttons = (opts.reply_markup?.inline_keyboard || []).flat().map(b => b.text);
        return [c.text, ...buttons].filter(Boolean);
    });
}

test('cancelling a pending request shows the title escaped once', async () => {
    const { lastInsertRowid: id } = q.insertPendingAuction.run({
        user_id: SELLER, username: 'seller', first_name: 'Sam', last_name: null,
        title: TITLE, full_text: TITLE, photo_ids: 'p', min_bid: 500, step: 50,
        end_at: new Date(Date.now() + 86_400_000).toISOString(), is_continuous: 0,
        continuous_minutes: 5, category: null, duration_days: 3, end_hour: 21
    });
    const bot = makeFakeBot();
    registerUserPostHandlers(bot);
    const from = { id: SELLER, username: 'seller' };

    await bot.click(from, SELLER, 'menu_pending');
    // Button labels are plain text, so the entities have to be decoded there.
    assert.ok(shown(bot).includes('❌ Tom & Jerry <3'), shown(bot).join('\n'));

    await bot.click(from, SELLER, `user_pen_cancel:${id}`);
    assert.ok(shown(bot).some(s => s.includes(`<b>${TITLE}</b>`)));
    await bot.click(from, SELLER, `user_pen_cancel_yes:${id}`);
    assert.ok(shown(bot).some(s => s.includes(`«${TITLE}»`) || s.includes(`"${TITLE}"`)));

    assert.equal(q.getPendingAuction.get(id).status, 'cancelled');
    assert.ok(!shown(bot).some(s => s.includes('&amp;amp;') || s.includes('&amp;lt;')));
});

test('/rating shows the lot title escaped once', async () => {
    db.prepare('INSERT INTO ratings (chat_id, message_id, rater_id, ratee_id, score, comment) VALUES (?, ?, ?, ?, 1, ?)')
        .run(CHANNEL, 10, WINNER, SELLER, 'ok & fast');
    const bot = makeFakeBot();
    const commands = [];
    bot.onText = (re, fn) => commands.push([re, fn]);
    registerRatingHandlers(bot);
    const [, rating] = commands.find(([re]) => re.test('/rating'));
    await rating({ from: { id: SELLER }, chat: { id: SELLER, type: 'private' }, text: '/rating' });

    const text = bot.sent(SELLER).at(-1).text;
    assert.ok(text.includes(TITLE), text);
    assert.doesNotMatch(text, /&amp;(?:amp|lt);/);
    assert.match(text, /ok &amp; fast/);
});

test('a ban reason built from a lot title is escaped once', async () => {
    db.prepare('INSERT OR IGNORE INTO admins (user_id) VALUES (?)').run(ADMIN);
    const bot = makeFakeBot();
    registerBanHandlers(bot);
    await bot.click({ id: ADMIN }, ADMIN, `adm_ban_do:w:${CHANNEL}:10`);

    const text = bot.sent(WINNER).at(-1).text;
    assert.ok(text.includes(TITLE), text);
    assert.doesNotMatch(text, /&amp;(?:amp|lt);/);
});

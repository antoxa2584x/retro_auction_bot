import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { isolate, makeFakeBot } from './helpers/setup.js';

isolate();
const { db, q } = await import('../src/services/db.js');
const { closeAuction } = await import('../src/services/scheduler.js');

const CHANNEL = -100123;
const SELLER = 555;
const ADMIN = 1;
const WINNER = 777;
let nextMsg = 10;

before(() => {
    q.initDefaults();
});

function insertLot({ creator, leader = null, price = 500 }) {
    const message_id = nextMsg++;
    q.insertAuction.run({
        chat_id: CHANNEL, message_id, title: 'Mario Kart 8 &lt;3', full_text: 'Mario Kart 8 &lt;3',
        photo_id: null, photo_ids: null, min_bid: 500, step: 50, current_price: price,
        admin_contact: `tg://user?id=${creator}`, end_at: new Date(Date.now() - 60_000).toISOString(),
        is_continuous: 0, continuous_minutes: 5, creator_id: creator, category: null
    });
    if (leader) {
        db.prepare('UPDATE auctions SET leader_id = ?, leader_name = ?, current_price = ? WHERE chat_id = ? AND message_id = ?')
            .run(leader, 'Winner', price, CHANNEL, message_id);
    }
    return message_id;
}

test('the seller hears that their lot sold, with the price', async () => {
    const bot = makeFakeBot();
    const id = insertLot({ creator: SELLER, leader: WINNER, price: 650 });
    await closeAuction(bot, CHANNEL, id);

    const toSeller = bot.sent(SELLER);
    assert.equal(toSeller.length, 1);
    assert.match(toSeller[0].text, /650/);
    assert.match(toSeller[0].text, /Mario Kart 8 &lt;3/);
    assert.equal(bot.sent(WINNER).length, 1, 'winner still notified');
});

test('the seller hears that their lot ended without bids', async () => {
    const bot = makeFakeBot();
    const id = insertLot({ creator: SELLER });
    await closeAuction(bot, CHANNEL, id);

    const toSeller = bot.sent(SELLER);
    assert.equal(toSeller.length, 1);
    assert.match(toSeller[0].text, /\/my/);
});

test('closing twice does not notify the seller twice', async () => {
    const bot = makeFakeBot();
    const id = insertLot({ creator: SELLER, leader: WINNER });
    await closeAuction(bot, CHANNEL, id);
    await closeAuction(bot, CHANNEL, id, true);
    assert.equal(bot.sent(SELLER).length, 1);
});

test('an admin who posted the lot gets only the existing admin notice', async () => {
    db.prepare('INSERT OR IGNORE INTO admins (user_id) VALUES (?)').run(ADMIN);
    const bot = makeFakeBot();
    const id = insertLot({ creator: ADMIN, leader: WINNER });
    await closeAuction(bot, CHANNEL, id);
    assert.equal(bot.sent(ADMIN).length, 1);
    db.prepare('DELETE FROM admins WHERE user_id = ?').run(ADMIN);
});

test('a seller who blocked the bot does not break the close', async () => {
    const bot = makeFakeBot();
    const send = bot.sendMessage;
    bot.sendMessage = async (chatId, ...rest) => {
        if (chatId === SELLER) throw new Error('ETELEGRAM: 403 Forbidden: bot was blocked by the user');
        return send(chatId, ...rest);
    };
    const id = insertLot({ creator: SELLER });
    await assert.doesNotReject(closeAuction(bot, CHANNEL, id));
    assert.equal(q.getAuction.get(CHANNEL, id).status, 'finished');
});

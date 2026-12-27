import { test } from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { isolate, assertTelegramHtml } from './helpers/setup.js';

isolate();

// A database from before titles were stored as safe HTML.
const RAW = {
    'Tom & Jerry': 'Tom &amp; Jerry',
    'Стан <3': 'Стан &lt;3',
    '<b>Sony PSP</b> <b>': 'Sony PSP',
    'Mario &amp; Luigi &lt;3': 'Mario &amp; Luigi &lt;3',
    'Sony PSP-3000': 'Sony PSP-3000'
};
const old = new Database('auction.sqlite3');
old.exec(`
    CREATE TABLE auctions (chat_id INTEGER, message_id INTEGER, title TEXT, full_text TEXT, photo_id TEXT,
        min_bid INTEGER, step INTEGER, current_price INTEGER, leader_id INTEGER, leader_name TEXT,
        admin_contact TEXT, end_at TEXT, status TEXT, participants_count INTEGER DEFAULT 0,
        PRIMARY KEY (chat_id, message_id));
    CREATE TABLE pending_auctions (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER, title TEXT,
        full_text TEXT, photo_ids TEXT, min_bid INTEGER, step INTEGER, end_at TEXT,
        is_continuous INTEGER DEFAULT 0, continuous_minutes INTEGER DEFAULT 5,
        status TEXT DEFAULT 'pending', created_at DATETIME DEFAULT CURRENT_TIMESTAMP);
`);
Object.keys(RAW).forEach((title, i) => {
    old.prepare("INSERT INTO auctions (chat_id, message_id, title, status) VALUES (-1, ?, ?, 'finished')").run(i + 1, title);
    old.prepare('INSERT INTO pending_auctions (user_id, title) VALUES (5, ?)').run(title);
});
old.close();

const { db } = await import('../src/services/db.js');

test('raw titles saved by older versions are made safe once, on start', () => {
    for (const table of ['auctions', 'pending_auctions']) {
        const titles = db.prepare(`SELECT title FROM ${table} ORDER BY rowid`).all().map(r => r.title);
        assert.deepEqual(titles, Object.values(RAW));
        titles.forEach(assertTelegramHtml);
    }
});

test('a lot typed into the channel by hand gets a safe title too', async () => {
    const { registerChannelPostHandler } = await import('../src/handlers/channelPost.js');
    const { q } = await import('../src/services/db.js');
    const { cancelAuctionJobs } = await import('../src/services/scheduler.js');
    q.initDefaults();
    db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('CHANNEL_ID', '-100')").run();
    const handlers = {};
    registerChannelPostHandler({
        on: (event, fn) => { handlers[event] = fn; },
        editMessageReplyMarkup: async () => true,
        sendMessage: async () => ({ message_id: 1 })
    });
    const text = '🎮 Аукціон!\n\nTom & Jerry <3\n\n🔸 Мінімальна ставка: 100\n🔸 Крок ставки: 50\n🕘 Завершення аукціону: 31.12 о 21:00';
    await handlers.channel_post({ chat: { id: -100 }, message_id: 900, text });
    // The scheduled close would keep the test process alive until the lot ends.
    cancelAuctionJobs(-100, 900);
    assert.equal(q.getAuction.get(-100, 900)?.title, 'Tom &amp; Jerry &lt;3');
});

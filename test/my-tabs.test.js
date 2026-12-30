import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { isolate } from './helpers/setup.js';

isolate();
const { db, q } = await import('../src/services/db.js');
const { makeMyLotsTabsKb, makeMyCarouselKb } = await import('../src/utils/keyboards.js');

const CHANNEL = -100123;
const SELLER = 555;
let nextMsg = 10;

before(() => {
    q.initDefaults();
});

function insertLot({ status = 'active', endsInHours = 1, creator = SELLER }) {
    const message_id = nextMsg++;
    q.insertAuction.run({
        chat_id: CHANNEL, message_id, title: `Lot ${message_id}`, full_text: 'x',
        photo_id: null, photo_ids: null, min_bid: 100, step: 10, current_price: 100,
        admin_contact: null, end_at: new Date(Date.now() + endsInHours * 3_600_000).toISOString(),
        is_continuous: 0, continuous_minutes: 5, creator_id: creator, category: null
    });
    if (status !== 'active') db.prepare('UPDATE auctions SET status=? WHERE chat_id=? AND message_id=?').run(status, CHANNEL, message_id);
    return message_id;
}

test('the tabs split a seller\'s lots into running and finished', () => {
    const late = insertLot({ endsInHours: 48 });
    const soon = insertLot({ endsInHours: 2 });
    const done1 = insertLot({ status: 'finished', endsInHours: -5 });
    const done2 = insertLot({ status: 'finished', endsInHours: -1 });
    insertLot({ creator: 999 });

    assert.deepEqual(q.countCreatedAuctionsByStatus.get(SELLER), { active: 2, finished: 2 });
    assert.deepEqual(q.getCreatedActiveAuctions.all(SELLER).map(a => a.message_id), [soon, late], 'soonest ending first');
    assert.deepEqual(q.getCreatedFinishedAuctions.all(SELLER).map(a => a.message_id), [done2, done1], 'newest first');
});

test('a seller with no lots counts zero, not null', () => {
    assert.deepEqual(q.countCreatedAuctionsByStatus.get(4242), { active: 0, finished: 0 });
});

test('the tabs keyboard shows each count and opens the drafts list', () => {
    const rows = makeMyLotsTabsKb({ active: 2, finished: 5, drafts: 1 }).inline_keyboard.flat();
    assert.deepEqual(rows.map(b => b.callback_data), ['my_tab:active', 'my_tab:finished', 'menu_pending', 'created_summary']);
    assert.match(rows[0].text, /2/);
    assert.match(rows[1].text, /5/);
    assert.match(rows[2].text, /1/);
});

test('a tab carousel keeps the seller buttons and leads back to the tabs', () => {
    const id = insertLot({ status: 'finished', endsInHours: -1 });
    const a = q.getAuction.get(CHANNEL, id);
    const kb = makeMyCarouselKb(0, 3, 'created_finished', a).inline_keyboard.flat();
    assert.ok(kb.some(b => b.callback_data?.startsWith('request_restart:')), 'restart offered on a finished lot');
    assert.ok(kb.some(b => b.callback_data === 'created_finished_next:0'));
    assert.equal(kb.at(-1).callback_data, 'my_tabs');
});

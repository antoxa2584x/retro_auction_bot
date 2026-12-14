import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isolate } from './helpers/setup.js';

isolate();
const { db, q } = await import('../src/services/db.js');
const { findAlertRecipients } = await import('../src/services/alerts.js');

test('keyword alerts match titles stored with HTML entities', () => {
    q.initDefaults();
    const cols = db.prepare('PRAGMA table_info(alert_keywords)').all().map(c => c.name);
    assert.ok(cols.includes('user_id') && cols.includes('keyword'));
    db.prepare('INSERT INTO alert_keywords (user_id, keyword) VALUES (?, ?)').run(31, 'tom & jerry');
    const recipients = findAlertRecipients({ title: 'Tom &amp; Jerry (Game Boy)', category: null, creator_id: 1 });
    assert.ok(recipients.has(31));
});

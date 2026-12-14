import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseAmount, stepPosition } from '../src/utils/input.js';

test('parseAmount reads grouped thousands', () => {
    assert.equal(parseAmount('1 000'), 1000);
    assert.equal(parseAmount(' 1 500 '), 1500);
    assert.equal(parseAmount('1 500'), 1500);
    assert.equal(parseAmount('500'), 500);
    assert.equal(parseAmount('0'), 0);
    assert.equal(parseAmount('1 000 000'), 1000000);
    assert.ok(parseAmount('99999999999999999999') > Number.MAX_SAFE_INTEGER, 'left to the caller to call too high');
});

test('parseAmount rejects anything it would have to guess at', () => {
    for (const s of ['1.500', '1,5', '500грн', '-5', '1e3', '', '  ', 'abc', '12a', '5 10', '12 34', '1\n000', '1  000', '1000 000']) {
        assert.equal(parseAmount(s), null, s);
    }
    assert.equal(parseAmount(undefined), null);
});

test('stepPosition counts only the steps in the order', () => {
    const order = ['IMAGE', 'TITLE', 'MIN_BID', 'STEP'];
    assert.deepEqual(stepPosition(order, 'IMAGE'), { n: 1, total: 4 });
    assert.deepEqual(stepPosition(order, 'STEP_CUSTOM', { STEP_CUSTOM: 'STEP' }), { n: 4, total: 4 });
    assert.equal(stepPosition(order, 'CONFIRM'), null);
});

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { sanitizeHtml, stripHtml, visibleLength, decodeEntities, truncateCaption } from '../src/utils/html.js';
import { assertTelegramHtml } from './helpers/setup.js';

test('escapes text that only looks like markup', () => {
    assert.equal(sanitizeHtml('Стан <3'), 'Стан &lt;3');
    assert.equal(sanitizeHtml('Ціна <500 грн'), 'Ціна &lt;500 грн');
    assert.equal(sanitizeHtml('Tom & Jerry'), 'Tom &amp; Jerry');
    assert.equal(sanitizeHtml('5 > 3'), '5 &gt; 3');
    assert.equal(sanitizeHtml('< 5 і > 2'), '&lt; 5 і &gt; 2');
});

test('keeps supported tags and maps synonyms', () => {
    assert.equal(sanitizeHtml('<b>Mario</b> <strong>Kart</strong>'), '<b>Mario</b> <b>Kart</b>');
    assert.equal(sanitizeHtml('<em>i</em><ins>u</ins><del>s</del>'), '<i>i</i><u>u</u><s>s</s>');
    assert.equal(sanitizeHtml('<a href="https://x.y/?a=1&b=2">link</a>'), '<a href="https://x.y/?a=1&amp;b=2">link</a>');
});

test('drops unsupported tags but keeps their text', () => {
    assert.equal(sanitizeHtml('<span class="x">hi</span>'), 'hi');
    assert.equal(sanitizeHtml('<tg-spoiler>secret</tg-spoiler>'), 'secret');
    assert.equal(sanitizeHtml('<b class="x">bold</b>'), '<b>bold</b>');
    assert.equal(sanitizeHtml('a<p>b</p>c'), 'a\nbc');
    assert.equal(sanitizeHtml('line<br>next'), 'line\nnext');
});

test('balances tags Telegram would reject', () => {
    assert.equal(sanitizeHtml('a<b>bold'), 'a<b>bold</b>');
    assert.equal(sanitizeHtml('x</b>y'), 'xy');
    assert.equal(sanitizeHtml('<b><i>x</b>'), '<b><i>x</i></b>');
    assert.equal(sanitizeHtml('<a>no href</a>'), 'no href');
});

test('keeps existing entities instead of double-escaping', () => {
    assert.equal(sanitizeHtml('&lt;3 &amp; &#169; &#x1F600;'), '&lt;3 &amp; &#169; &#x1F600;');
});

test('is idempotent', () => {
    for (const s of ['Стан <3 & ok', 'a<b>bold', '<b>x</b> 5 > 3', 'Tom &amp; Jerry', '<a href="u">l</a>']) {
        const once = sanitizeHtml(s);
        assert.equal(sanitizeHtml(once), once, s);
    }
});

test('output is always valid Telegram HTML', () => {
    const inputs = ['<3', 'a < b > c & d', '<b>open', '</i>close', '<b><i>x</b></i>', '<<b>>', '&', '&&amp;', '<a href="x">a<a href="y">b</a></a>', 'emoji 🎮 <3'];
    for (const s of inputs) assert.doesNotThrow(() => assertTelegramHtml(sanitizeHtml(s)), s);
});

test('visibleLength counts what Telegram shows', () => {
    assert.equal(visibleLength('<b>abc</b>'), 3);
    assert.equal(visibleLength('&lt;3 &amp;'), 4);
    assert.equal(visibleLength(sanitizeHtml('Стан <3')), 'Стан <3'.length);
});

test('stripHtml keeps entities and drops tags', () => {
    assert.equal(stripHtml('<b>Tom &amp; Jerry</b>\n#gc'), 'Tom &amp; Jerry #gc');
    assert.equal(stripHtml('&lt;3'), '&lt;3');
});

test('text that merely looks like a tag stays text', () => {
    assert.equal(sanitizeHtml("Works great <i think it's mint> see photos"), "Works great &lt;i think it's mint&gt; see photos");
    assert.equal(sanitizeHtml('<b 500>'), '&lt;b 500&gt;');
    assert.equal(sanitizeHtml('Works <maybe> great'), 'Works &lt;maybe&gt; great');
});

test('nothing is nested inside code or pre', () => {
    assert.equal(sanitizeHtml('<code><b>x</b></code>'), '<code>x</code>');
    assert.equal(sanitizeHtml('<pre><code>x</code></pre>'), '<pre><code>x</code></pre>');
});

test('decodeEntities gives back the plain text', () => {
    assert.equal(decodeEntities('Tom &amp; Jerry &lt;3 &#8212; &#x27;x&#x27; &unknown;'), "Tom & Jerry <3 \u2014 'x' &unknown;");
});

test('truncateCaption counts visible characters and never splits an entity', () => {
    const short = '&lt;'.repeat(300);
    assert.equal(truncateCaption(short), short, '300 visible characters fit');

    const long = '<b>' + 'a&lt;'.repeat(600) + '</b>';
    const cut = truncateCaption(long);
    assert.equal(visibleLength(cut), 1024);
    assert.ok(cut.endsWith('...</b>'));
    assert.doesNotThrow(() => assertTelegramHtml(cut));
});

test('truncateCaption does not split an emoji', () => {
    const cut = truncateCaption('🎮'.repeat(600));
    assert.doesNotMatch(cut, /[\ud800-\udbff](?![\udc00-\udfff])/);
    assert.ok(visibleLength(cut) <= 1024);
});

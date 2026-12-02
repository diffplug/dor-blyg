import assert from 'node:assert/strict';
import { test } from 'node:test';
import { brokenQuotes, normalizeSelection, quotableText, quoteLines, quotes } from '../src/quotes.ts';

const ID = '6jdkex3bg0gkcnnfn8030rzqyd';

test('quotable text has one line per block, with entities decoded', () => {
  assert.equal(quotableText('<p>One &amp; <em>two</em>\nwrapped</p><ul><li>three</li></ul><script>x</script>'), 'One & two wrapped\nthree');
});

test('a quote of two paragraphs matches; one that welds them does not', () => {
  const text = quotableText('<p>First one.</p><p>Second one.</p>');
  const md = (s: string) => `![[${ID}]]\n${quoteLines(s)}\n\nMine.\n`;
  const broken = (s: string) => brokenQuotes(md(s), () => text).length;
  assert.equal(broken('one.\nSecond'), 0);
  assert.equal(broken('one. Second'), 1);
  assert.equal(broken('First … one.'), 1);
});

test('a blank line ends a quote, and a directive in code is not one', () => {
  const found = quotes(`![[${ID}]]\n\n> mine\n\n\`\`\`\n![[${ID}]]\n\`\`\`\n![[${ID} | label]]\n> theirs\n`);
  assert.deepEqual(found.map(q => q.selection), [null, 'theirs']);
});

test('a browser selection normalizes to the source form', () => {
  assert.equal(normalizeSelection('  First   one. \n\n Second '), 'First one.\nSecond');
});

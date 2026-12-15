import test from 'node:test';
import assert from 'node:assert/strict';
import { extractKeys } from '../scripts/i18n-keys.mjs';
import { locales, messagesFor, matchLocale, resolveLocale, translator } from '../dist/index.js';
import { dashboardPage } from '../dist/ui/page.js';

const keys = extractKeys();
const placeholders = text => [...text.matchAll(/\{(\w+)\}/g)].map(m => m[1]).sort();
const tags = text => [...text.matchAll(/<\/?([a-z]+)[^>]*>/g)].map(m => m[0]).sort();

for (const locale of locales.filter(code => code !== 'en')) {
  test(`${locale} catalog covers every interface message`, () => {
    const messages = messagesFor(locale);
    assert.deepEqual(keys.filter(key => !(key in messages)), [], 'missing translations');
    assert.deepEqual(Object.keys(messages).filter(key => !keys.includes(key)), [], 'stale translations');
  });
  test(`${locale} translations keep placeholders and markup`, () => {
    for (const [key, value] of Object.entries(messagesFor(locale))) {
      assert.ok(value.trim(), `empty translation for ${JSON.stringify(key)}`);
      assert.deepEqual(placeholders(value), placeholders(key), `placeholders differ for ${JSON.stringify(key)}`);
      assert.deepEqual(tags(value), tags(key), `markup differs for ${JSON.stringify(key)}`);
    }
  });
}

test('locale follows the setting, then the browser preference', () => {
  assert.equal(resolveLocale('ja', 'vi-VN,vi;q=0.9'), 'ja');
  assert.equal(resolveLocale('auto', 'fr-FR,ko;q=0.8,en;q=0.5'), 'ko');
  assert.equal(resolveLocale('auto', 'zh-TW'), 'zh');
  assert.equal(resolveLocale(undefined, ''), 'en');
  assert.equal(matchLocale(['vi-VN']), 'vi');
  assert.equal(matchLocale('de;q=1,ja;q=0'), 'en');
});

test('translator fills placeholders and falls back to English', () => {
  const t = translator('en');
  assert.equal(t('{n} passed', { n: 3 }), '3 passed');
  assert.equal(translator('vi')('Not a real message {x}', { x: 1 }), 'Not a real message 1');
});

test('dashboard renders in the requested language', () => {
  const html = dashboardPage('1.0.0', { locale: 'ja' });
  assert.match(html, /<html lang="ja">/);
  assert.ok(html.includes(messagesFor('ja')['Your tunnels']));
  assert.ok(html.includes('"locale":"ja"'));
});

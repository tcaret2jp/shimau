import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { envText, checkContact, sendContact, formUrl, CONTACT_KIND, CONTACT_MAX } from '../extension/lib/contact.js';

const base = { extension: '0.4.3', os: 'Mac', userAgent: 'Mozilla/5.0 Chrome/143.0.0.0 Safari/537.36' };
const msg = { id: 'abcdefgh-1', kind: 'idea', email: ' a@example.com ', body: ' a\nb & c ', env: 'OS Mac' };

test('envText：バージョンと OS だけを並べる', () => {
  const helper = { connected: true, version: '0.4.3', os: 'darwin', arch: 'arm64' };
  assert.equal(envText({ ...base, helper }), '拡張機能 0.4.3\nヘルパー 0.4.3（darwin/arm64）\nOS Mac\nChromium 143');
  assert.match(envText({ ...base, helper: { connected: false } }), /ヘルパー 未接続/);
  assert.match(envText({ ...base, helper: { connected: false, pending: true } }), /ヘルパー 確認中/);
});

test('checkContact：内容とメールアドレスは必須', () => {
  assert.deepEqual(Object.keys(checkContact({ body: ' ', email: '' })), ['body', 'email']);
  for (const email of ['a', 'a@b', 'a b@example.com', '@example.com']) assert.ok(checkContact({ body: 'x', email }).email, email);
  assert.deepEqual(checkContact({ body: 'x', email: ' a@example.com ' }), {});
});

test('sendContact：受け口が ok を返したときだけ成功', async () => {
  let sent;
  const reply = (o, ok = true) => async (_, init) => ((sent = JSON.parse(init.body)), { ok, json: async () => o });
  assert.equal(await sendContact(msg, reply({ ok: true })), true);
  assert.deepEqual(sent, { id: 'abcdefgh-1', kind: '機能の要望', email: 'a@example.com', body: 'a\nb & c', env: 'OS Mac' });
  assert.equal(await sendContact(msg, reply({ ok: false })), false);
  assert.equal(await sendContact(msg, reply({ ok: true }, false)), false);
  assert.equal(await sendContact(msg, async () => { throw new TypeError('offline'); }), false);
});

test('formUrl：書いた内容を引き継ぐ。長すぎるときは内容を省く', () => {
  const a = formUrl(msg);
  const p = new URL(a.url).searchParams;
  assert.equal(a.withBody, true);
  assert.equal(p.get('entry.1215432136'), '機能の要望');
  assert.equal(p.get('entry.604880998'), msg.body);
  assert.equal(p.get('entry.1387244727'), 'OS Mac');
  const b = formUrl({ ...msg, body: 'あ'.repeat(2000) });
  assert.equal(b.withBody, false);
  assert.ok(b.url.length <= 6000);
});

test('受け口と、種類・文字数の上限がそろっている', () => {
  const gs = readFileSync(new URL('../contact-form/Code.js', import.meta.url), 'utf8');
  for (const k of Object.values(CONTACT_KIND)) assert.ok(gs.includes(`'${k.label}'`));
  assert.ok(gs.includes(`email: ${CONTACT_MAX.email}, body: ${CONTACT_MAX.body}`));
});

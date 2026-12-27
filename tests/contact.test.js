import { test } from 'node:test';
import assert from 'node:assert/strict';
import { contactUrl, envText, CONTACT_KIND } from '../extension/lib/contact.js';

const base = { extension: '0.4.3', os: 'Mac', userAgent: 'Mozilla/5.0 Chrome/143.0.0.0 Safari/537.36' };

test('envText：バージョンと OS だけを並べる', () => {
  const helper = { connected: true, version: '0.4.3', os: 'darwin', arch: 'arm64' };
  assert.equal(envText({ ...base, helper }), '拡張機能 0.4.3\nヘルパー 0.4.3（darwin/arm64）\nOS Mac\nChromium 143');
  assert.match(envText({ ...base, helper: { connected: false } }), /ヘルパー 未接続/);
  assert.match(envText({ ...base, helper: { connected: false, pending: true } }), /ヘルパー 確認中/);
});

test('contactUrl：種類と動作環境が入力済みになる', () => {
  for (const [k, label] of Object.entries(CONTACT_KIND)) {
    const u = new URL(contactUrl(k, 'a\nb & c'));
    assert.equal(u.hostname, 'docs.google.com');
    assert.equal(u.searchParams.get('entry.1215432136'), label);
    assert.equal(u.searchParams.get('entry.1387244727'), 'a\nb & c');
  }
});

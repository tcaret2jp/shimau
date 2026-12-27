// サブフォルダへの自動振り分け（要件 F9）：拡張機能の純粋関数と、中継サーバー
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cleanUrl, pageOf, classify, orderFolders, addRecent, placeName } from '../extension/lib/subfolder.js';
import { buildExport, parseImport } from '../extension/lib/backup.js';
import { parseInput, buildRequest, readAnswer, allow, GET, POST, OPTIONS, LIMIT } from '../api/extension/subfolder.mjs';

test('cleanUrl：? # ;jsessionid を送らない', () => {
  assert.equal(cleanUrl('https://p.ac.jp/up/a.xhtml;jsessionid=ABC?id=1#x'), 'https://p.ac.jp/up/a.xhtml');
  assert.equal(cleanUrl('https://user:pw@p.ac.jp/a;x=1/b'), 'https://p.ac.jp/a/b');
  assert.equal(cleanUrl('chrome://settings'), '');
  assert.equal(cleanUrl(undefined), '');
});

test('pageOf：ダウンロードしたサイトのページだけを使う', () => {
  const host = 'p.ac.jp';
  const portal = { title: '線形代数', url: 'https://p.ac.jp/c?id=1', active: true };
  const other = { title: '秘密のメモ', url: 'https://memo.example/x', active: true };
  const none = { title: '', url: '' };
  assert.deepEqual(pageOf({ tabs: [other, portal], referrer: 'https://p.ac.jp/c?id=1', host }), { title: '線形代数', url: 'https://p.ac.jp/c' });
  assert.deepEqual(pageOf({ tabs: [other], referrer: 'https://p.ac.jp/c', host }), { title: '', url: 'https://p.ac.jp/c' });
  assert.deepEqual(pageOf({ tabs: [portal], referrer: 'https://p.ac.jp/', host }), { title: '線形代数', url: 'https://p.ac.jp/' }); // オリジンだけの referrer
  const c2 = { title: '物理学', url: 'https://p.ac.jp/c?id=2', active: true };
  const c1 = { ...portal, active: false };
  assert.equal(pageOf({ tabs: [c2, c1], referrer: 'https://p.ac.jp/c?id=1', host }).title, '線形代数'); // ? まで同じページを選ぶ
  assert.equal(pageOf({ tabs: [c2, c1], referrer: 'https://p.ac.jp/c?id=3', host }).title, ''); // どちらかわからない
  assert.equal(pageOf({ tabs: [c2], referrer: 'https://p.ac.jp/c?id=1', host }).title, ''); // 元のタブは閉じられた
  assert.equal(pageOf({ tabs: [{ ...c2, url: 'https://p.ac.jp/?id=2' }], referrer: 'https://p.ac.jp/?id=1', host }).title, '');
  assert.equal(pageOf({ tabs: [c2], referrer: 'https://p.ac.jp/other', host }).title, ''); // 同じサイトの別のページ
  assert.deepEqual(pageOf({ active: portal, host }), { title: '線形代数', url: 'https://p.ac.jp/c' });
  assert.deepEqual(pageOf({ active: other, host }), none); // 判定したサイトと違うタブ
  assert.deepEqual(pageOf({ host }), none);
});

test('classify：自信あり・なし・失敗', async () => {
  const folders = ['物理学', '線形代数'];
  const reply = (body, ok = true) => async () => ({ ok, status: ok ? 200 : 502, json: async () => body });
  const q = { filename: 'a.pdf', page: { title: 't', url: 'u' }, folders };
  assert.deepEqual(await classify(q, reply({ index: 1, sure: true })), { sub: '線形代数' });
  assert.deepEqual(await classify(q, reply({ index: 0, sure: false })), { suggest: '物理学' });
  await assert.rejects(classify(q, reply({}, false)), (e) => !e.preparing);
  await assert.rejects(classify(q, async () => ({ ok: false, status: 503 })), (e) => e.preparing);
  await assert.rejects(classify(q, reply({ index: 9, sure: true })));
});

test('orderFolders・addRecent・placeName', () => {
  assert.deepEqual(orderFolders(['b', 'c', 'a', 'd'], 'c', ['d']), ['c', 'd', 'a', 'b']);
  assert.deepEqual(addRecent(['a', 'b'], 'b'), ['b', 'a']);
  assert.equal(addRecent(['1', '2', '3', '4', '5'], '6').length, 5);
  assert.equal(placeName('大学', '物理学'), '大学 › 物理学');
  assert.equal(placeName('大学', ''), '大学');
});

test('バックアップ：AI の設定を引き継ぐ', () => {
  const S = { rules: [{ id: 'r', domain: 'p.ac.jp', destId: 'd', includeSubdomains: true, enabled: true, ai: true }], dests: [{ id: 'd', name: '大学', paths: {} }] };
  assert.equal(parseImport(JSON.stringify(buildExport(S))).rules[0].ai, true);
});

const ORIGIN = 'chrome-extension://clnofopcnjnjgknoflaipaohdofeolng';
const input = { filename: '線形代数_10.pdf', title: '授業', url: 'https://p.ac.jp/', folders: ['物理学', '線形代数'] };
const answers = (choice, p, clue) => ({ answers: { folder: { choice, probabilities: { [choice]: p } }, clue: { noul: clue } } });

test('中継：入力の確認', () => {
  assert.deepEqual(parseInput(input), input);
  assert.equal(parseInput({ ...input, folders: [] }), null);
  assert.equal(parseInput({ ...input, folders: Array(256).fill('a') }), null);
  assert.equal(parseInput({ ...input, folders: [1] }), null);
  assert.equal(parseInput({ ...input, filename: '' }), null);
  assert.equal(parseInput(null), null);
  assert.equal(parseInput({ ...input, title: 'x'.repeat(9999) }).title.length, LIMIT.title);
});

test('中継：答えの読み取りと基準', () => {
  assert.deepEqual(readAnswer(answers('folder_1', 0.95, 0.9), 2), { index: 1, sure: true });
  assert.equal(readAnswer(answers('folder_1', 0.6, 0.9), 2).sure, false);
  assert.equal(readAnswer(answers('folder_1', 1, 0.1), 2).sure, false); // 手がかりがない
  assert.equal(readAnswer(answers('folder_5', 1, 1), 2), null);
  assert.equal(readAnswer({}, 2), null);
  assert.deepEqual(buildRequest(input).questions.folder.criteria, { folder_0: '物理学', folder_1: '線形代数' });
});

test('中継：1 分あたりの回数', () => {
  const t = 10_000_000;
  for (let i = 0; i < 30; i++) assert.equal(allow('a', t), true);
  assert.equal(allow('a', t), false);
  assert.equal(allow('b', t), true);
  assert.equal(allow('a', t + 60_000), true);
});

test('中継：キーの有無・送信元・エラー', async (t) => {
  const post = (body, origin = ORIGIN) => POST(new Request('https://x/api', { method: 'POST', headers: { origin }, body }));
  const realFetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = realFetch;
    delete process.env.JEV_API_KEY;
  });
  t.mock.method(console, 'error', () => {});
  delete process.env.JEV_API_KEY;
  assert.equal((await post(JSON.stringify(input))).status, 503);
  assert.deepEqual(await GET().json(), { ready: false });
  process.env.JEV_API_KEY = 'test-key';
  let sent;
  globalThis.fetch = async (url, o) => ((sent = { url, ...o }), Response.json(answers('folder_1', 0.95, 0.9)));
  const res = await post(JSON.stringify(input));
  assert.deepEqual(await res.json(), { index: 1, sure: true });
  assert.equal(res.headers.get('access-control-allow-origin'), ORIGIN);
  assert.equal(sent.headers.Authorization, 'Bearer test-key');
  assert.equal((await post(JSON.stringify(input), 'https://evil.example')).status, 403);
  assert.equal((await post('{')).status, 400);
  assert.equal((await post('x'.repeat(LIMIT.body + 1))).status, 400);
  globalThis.fetch = async () => new Response('secret', { status: 401 });
  const bad = await post(JSON.stringify(input));
  assert.equal(bad.status, 502);
  assert.deepEqual(await bad.json(), { error: 'jev' });
  assert.equal(OPTIONS().status, 204);
});

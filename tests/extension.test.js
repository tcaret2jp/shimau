// 拡張機能の純粋関数のテスト：node --test tests/
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { hostOf, normalizeDomain, findRule, pickSourceHost, ruleMatches, siteDomain } from '../extension/lib/domain.js';
import { detectKind } from '../extension/lib/kinds.js';
import { buildExport, parseImport, previewMerge, mergeImport } from '../extension/lib/backup.js';

test('hostOf', () => {
  assert.equal(hostOf('https://Drive.Google.com/x?y'), 'drive.google.com');
  assert.equal(hostOf('http://example.com.:8080/'), 'example.com');
  assert.equal(hostOf('chrome://settings'), null);
  assert.equal(hostOf('file:///tmp/a'), null);
  assert.equal(hostOf(''), null);
  assert.equal(hostOf('not a url'), null);
});

test('normalizeDomain', () => {
  assert.equal(normalizeDomain('https://www.Example.com/path?q=1'), 'example.com');
  assert.equal(normalizeDomain('  drive.google.com '), 'drive.google.com');
  assert.equal(normalizeDomain('日本語.jp'), 'xn--wgv71a119e.jp');
  assert.equal(normalizeDomain('localhost'), 'localhost');
  assert.equal(normalizeDomain(''), null);
  assert.equal(normalizeDomain('a b.com'), null);
  assert.equal(normalizeDomain('-bad.com'), null);
});

const rules = [
  { id: '1', domain: 'google.com', includeSubdomains: true, enabled: true, destId: 'a' },
  { id: '2', domain: 'drive.google.com', includeSubdomains: true, enabled: true, destId: 'b' },
  { id: '3', domain: 'github.com', includeSubdomains: false, enabled: true, destId: 'c' },
  { id: '4', domain: 'archive.org', includeSubdomains: true, enabled: false, destId: 'd' },
];

test('findRule：より具体的なドメインを優先', () => {
  assert.equal(findRule(rules, 'drive.google.com').id, '2');
  assert.equal(findRule(rules, 'docs.drive.google.com').id, '2');
  assert.equal(findRule(rules, 'mail.google.com').id, '1');
  assert.equal(findRule(rules, 'google.com').id, '1');
});

test('findRule：完全一致のみ・www・OFF', () => {
  assert.equal(findRule(rules, 'github.com').id, '3');
  assert.equal(findRule(rules, 'www.github.com').id, '3');
  assert.equal(findRule(rules, 'gist.github.com'), null);
  assert.equal(findRule(rules, 'archive.org'), null);
  assert.equal(findRule(rules, 'archive.org', { onlyEnabled: false }).id, '4');
});

test('findRule：子ドメインのルールが OFF なら、親ドメインのルールでも振り分けない', () => {
  const rs = [
    { id: 'p', domain: 'example.com', includeSubdomains: true, enabled: true, destId: 'a' },
    { id: 'c', domain: 'private.example.com', includeSubdomains: false, enabled: false, destId: 'b' },
  ];
  assert.equal(findRule(rs, 'private.example.com'), null);
  assert.equal(findRule(rs, 'private.example.com', { onlyEnabled: false }).id, 'c');
  assert.equal(findRule(rs, 'www.example.com').id, 'p');
  assert.equal(findRule(rs, 'other.example.com').id, 'p');
});

test('findRule：似た名前に一致しない', () => {
  assert.equal(findRule(rules, 'notgoogle.com'), null);
  assert.equal(findRule(rules, 'google.com.evil.net'), null);
  assert.equal(ruleMatches(rules[0], null), false);
});

test('pickSourceHost：referrer → タブ → ファイルURL', () => {
  assert.equal(pickSourceHost({ referrer: 'https://drive.google.com/', url: 'https://doc-0s.googleusercontent.com/x' }), 'drive.google.com');
  assert.equal(pickSourceHost({ referrer: '', tabUrl: 'https://notion.so/p', url: 'https://s3.amazonaws.com/f' }), 'notion.so');
  assert.equal(pickSourceHost({ referrer: '', tabUrl: 'chrome://newtab', finalUrl: 'https://github.com/a.zip', url: 'https://x.com/r' }), 'github.com');
  assert.equal(siteDomain('www.example.com'), 'example.com');
});

test('detectKind', () => {
  assert.equal(detectKind('~/Library/CloudStorage/GoogleDrive-a@b.com/マイドライブ/大学'), 'drive');
  assert.equal(detectKind('G:\\マイドライブ\\大学'), 'drive');
  assert.equal(detectKind('G:\\My Drive\\x'), 'drive');
  assert.equal(detectKind('~/Library/CloudStorage/Dropbox/資料'), 'dropbox');
  assert.equal(detectKind('C:\\Users\\t\\Dropbox\\資料'), 'dropbox');
  assert.equal(detectKind('/Volumes/T7/動画'), 'ssd');
  assert.equal(detectKind('E:\\動画'), 'ssd');
  assert.equal(detectKind('C:\\Users\\t\\Documents'), 'local');
  assert.equal(detectKind('~/Developer'), 'local');
  assert.equal(detectKind(''), 'local');
});

test('バックアップ：書き出し→読み込みで元に戻る', () => {
  const S = {
    rules: [{ id: 'r1', domain: 'notion.so', destId: 'd1', includeSubdomains: false, enabled: true, extra: 'x' }],
    dests: [{ id: 'd1', name: '資料', paths: { mac: '/m', win: '' } }],
  };
  const out = buildExport(S, new Date('2026-11-17T00:00:00Z'));
  const back = parseImport(JSON.stringify(out));
  assert.deepEqual(back.rules, [{ id: 'r1', domain: 'notion.so', destId: 'd1', includeSubdomains: false, enabled: true }]);
  assert.deepEqual(back.dests, [{ id: 'd1', name: '資料', paths: { mac: '/m', win: '' } }]);
});

test('バックアップ：不正なファイル', () => {
  assert.throws(() => parseImport('{'), /JSON/);
  assert.throws(() => parseImport('{"rules":[]}'), /バックアップファイルではありません/);
  const bad = parseImport(
    JSON.stringify({ format: 'shimau', rules: [{ domain: 'a b', destId: 'd' }, { domain: 'ok.com', destId: 'missing' }], dests: [{ id: 'd', name: 'x' }] }),
  );
  assert.equal(bad.rules.length, 0);
  // 同じ id の保存先が複数あるファイルは受け付けない
  const dup = { format: 'shimau', rules: [], dests: [{ id: 'd', name: 'a' }, { id: 'd', name: 'b' }] };
  assert.throws(() => parseImport(JSON.stringify(dup)), /重複/);
});

test('バックアップ：取り込み（OS 別パスを消さない・上書き選択）', () => {
  let n = 0;
  const newId = () => 'new' + ++n;
  const cur = {
    rules: [{ id: 'a', domain: 'x.com', destId: 'd1', includeSubdomains: true, enabled: true }],
    dests: [{ id: 'd1', name: 'Drive', paths: { mac: '/mac/drive', win: '' } }],
  };
  const inc = {
    rules: [
      { id: 'b', domain: 'x.com', destId: 'd2', includeSubdomains: false, enabled: true },
      { id: 'c', domain: 'y.com', destId: 'd1', includeSubdomains: true, enabled: true },
    ],
    dests: [
      { id: 'd1', name: 'Drive', paths: { mac: '', win: 'G:\\drive' } },
      { id: 'd2', name: 'SSD', paths: { mac: '', win: 'E:\\' } },
    ],
  };
  assert.deepEqual(previewMerge(cur, inc), { added: 1, conflicts: 1, dests: 2 });
  const keep = mergeImport(cur, inc, { overwrite: false, newId });
  assert.deepEqual(keep.dests[0].paths, { mac: '/mac/drive', win: 'G:\\drive' });
  assert.equal(keep.rules.find((r) => r.domain === 'x.com').destId, 'd1');
  assert.equal(keep.rules.length, 2);
  const over = mergeImport(cur, inc, { overwrite: true, newId });
  const x = over.rules.find((r) => r.domain === 'x.com');
  assert.equal(x.destId, 'd2');
  assert.equal(x.id, 'a'); // 既存の id は保つ
  assert.equal(cur.dests[0].paths.win, ''); // 元のデータは変更しない
});

// ---- 接続待ち・アップデート（2026-11-19） ----
import { planRetry, movedMessage, sameFile, WAIT_MS } from '../extension/lib/waiting.js';
import { cmpVersion, needsUpdate } from '../extension/lib/update.js';

test('planRetry：期限切れ・保存先なし・保存先ごとに分ける', () => {
  const now = 1_000_000_000_000;
  const dests = [
    { id: 'ssd', paths: { mac: '/Volumes/T7/動画', win: 'E:\\動画' } },
    { id: 'nas', paths: { mac: '/Volumes/NAS' } },
  ];
  const w = (historyId, destId, ago) => ({ historyId, destId, src: `/dl/${historyId}`, since: now - ago });
  const waiting = [w('b', 'ssd', 1000), w('a', 'ssd', 5000), w('old', 'ssd', WAIT_MS), w('gone', 'deleted', 10), w('nas', 'nas', 10)];
  const mac = planRetry(waiting, dests, 'mac', now);
  assert.deepEqual(mac.expired.map((x) => x.historyId), ['old']);
  assert.deepEqual(mac.orphan.map((x) => x.historyId), ['gone']);
  assert.deepEqual([...mac.byDir.keys()], ['/Volumes/T7/動画', '/Volumes/NAS']);
  assert.deepEqual(mac.byDir.get('/Volumes/T7/動画').map((x) => x.historyId), ['a', 'b']); // 古い順
  // Windows では NAS のパスがないので待つのをやめる
  const win = planRetry(waiting, dests, 'win', now);
  assert.deepEqual(win.orphan.map((x) => x.historyId).sort(), ['gone', 'nas']);
  assert.deepEqual([...win.byDir.keys()], ['E:\\動画']);
});

test('movedMessage', () => {
  assert.equal(movedMessage(['a.mp4']), 'a.mp4');
  assert.equal(movedMessage(['a.mp4', 'b.wav', 'c.mov']), 'a.mp4 ほか 2 件');
});

test('cmpVersion / needsUpdate', () => {
  assert.ok(cmpVersion('0.10.0', '0.9.9') > 0);
  assert.ok(cmpVersion('0.3.0', '0.3.1') < 0);
  assert.equal(cmpVersion('1.0', '1.0.0'), 0);
  assert.equal(needsUpdate('0.3.1', '0.3.0', '0.3.1'), true); // 拡張機能だけ古い
  assert.equal(needsUpdate('0.3.1', '0.3.1', '0.3.0'), true); // ヘルパーだけ古い
  assert.equal(needsUpdate('0.3.1', '0.3.1', '0.3.1'), false);
  assert.equal(needsUpdate('0.3.0', '0.3.1', undefined), false); // 手元のほうが新しい
  assert.equal(needsUpdate(undefined, '0.3.0', '0.3.0'), false);
});

test('sameFile：同じ名前の別のファイルを取り違えない', () => {
  const w = { size: 100, endTime: 1_000_000 };
  assert.equal(sameFile(w, { size: 100, mtime: 999_000 }), 'same');
  assert.equal(sameFile(w, null), 'gone');
  assert.equal(sameFile(w, { size: 101, mtime: 999_000 }), 'replaced');
  assert.equal(sameFile(w, { size: 100, mtime: 1_000_000 + 10 * 60 * 1000 }), 'replaced'); // あとからダウンロードし直したもの
  assert.equal(sameFile({}, { size: 5, mtime: 9 }), 'same'); // 情報がない古い記録
});

test('reasonText：原因が決まらないエラーは詳しい理由を添える・決まるものは添えない', async () => {
  const { reasonText } = await import('../extension/lib/native.js');
  assert.equal(reasonText('COPY_FAILED', 'disk full'), 'コピーに失敗しました（disk full）');
  assert.equal(reasonText('COPY_FAILED'), 'コピーに失敗しました');
  assert.equal(reasonText('SRC_NOT_FOUND', 'stat x: no such file'), 'ダウンロードしたファイルが見つかりません');
  assert.equal(reasonText('UNKNOWN_CODE', 'なにか'), 'なにか');
  assert.match(reasonText('NO_ACCESS', '...'), /許可がありません/);
});

test('isNoAccess：新しいヘルパーの NO_ACCESS と、古いヘルパーの operation not permitted', async () => {
  const { isNoAccess } = await import('../extension/lib/native.js');
  assert.equal(isNoAccess('NO_ACCESS'), true);
  assert.equal(isNoAccess('COPY_FAILED', 'operation not permitted'), true);
  assert.equal(isNoAccess('COPY_FAILED', 'no space left on device'), false);
  assert.equal(isNoAccess('DEST_NOT_FOUND', 'operation not permitted'), false);
});

test('sameFile：OS に止められて調べられないファイルは、消えたことにも同じことにもしない', async () => {
  const { sameFile } = await import('../extension/lib/waiting.js');
  assert.equal(sameFile({ size: 10, endTime: 1 }, { denied: true }), 'unknown');
  assert.equal(sameFile({ size: 10, endTime: 1 }, null), 'gone');
});

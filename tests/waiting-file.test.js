import test from 'node:test';
import assert from 'node:assert/strict';
import { sameFile } from '../extension/lib/waiting.js';

test('sameFile：接続待ちにしたときのファイルと比べる', () => {
  const w = { size: 5, endTime: 100_000, file: { size: 5, mtime: 90_000, id: '1' } };
  assert.equal(sameFile(w, { size: 5, mtime: 90_000, id: '1' }), 'same');
  assert.equal(sameFile(w, { size: 5, mtime: 90_000 }), 'same'); // 番号を返さない古いヘルパー
  assert.equal(sameFile(w, { size: 5, mtime: 100_000 }), 'replaced');
  assert.equal(sameFile(w, { size: 5, mtime: 90_000, id: '2' }), 'replaced');
});

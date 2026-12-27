// バックグラウンド：ダウンロードを監視し、ルールに一致したものだけ完了後にヘルパーで移動する
// あわせて、保存先の接続待ち（lib/waiting.js）とアップデート（lib/update.js）を受け持つ
import { findRule, pickSourceHost } from './lib/domain.js';
import { loadConfig, addHistory, updateHistory, updateWaiting, updatePicks, newId, currentOs } from './lib/store.js';
import { classify, pageOf, addRecent, placeName, MAX_FOLDERS } from './lib/subfolder.js';
import { call, session, reasonText, isNoAccess } from './lib/native.js';
import { planRetry, addWaiting, resolveWaiting, cancelWaiting, movedMessage, sameFile, WAIT_TEXT, RETRY_ALARM } from './lib/waiting.js';
import {
  UPDATE_ALARM,
  CHECK_MINUTES,
  getUpdate,
  patchUpdate,
  needsUpdate,
  extVersion,
  updateErrorText,
} from './lib/update.js';

// ダウンロード開始時の判定結果。小さいファイルは判定より先に完了することがあるので Promise で持つ。
// サービスワーカーが眠っても続きができるよう、storage.session にも保存する。
const decisions = new Map();
const deciding = new Set(); // 判定中（まだ storage.session に書いていない）のダウンロード。更新はこれも待つ
const pendingKey = (id) => `pending:${id}`;
const notifKey = (id) => `notif:${id}`;

chrome.downloads.onCreated.addListener((item) => {
  if (item.byExtensionId === chrome.runtime.id) return; // 自分のバックアップ書き出しなどは対象外
  deciding.add(item.id);
  const p = decide(item)
    .catch((e) => {
      console.error('decide failed', e);
      return null;
    })
    .finally(() => deciding.delete(item.id));
  decisions.set(item.id, p);
});

async function decide(item) {
  const { rules, dests } = await loadConfig();
  if (!rules.some((r) => r.enabled)) return null;
  let tabUrl = null;
  if (!item.referrer) {
    // referrer が取れないときは、今開いているタブで判定する
    const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true }).catch(() => []);
    tabUrl = tab?.url || null;
  }
  const host = pickSourceHost({ referrer: item.referrer, tabUrl, finalUrl: item.finalUrl, url: item.url });
  const rule = findRule(rules, host);
  if (!rule) return null; // 一致しないダウンロードには一切介入しない
  const dest = dests.find((d) => d.id === rule.destId);
  if (!dest) return null;
  const decision = { ruleId: rule.id, destId: dest.id, site: host };
  if (rule.ai) {
    // AI に渡すページの情報は、完了するころには別のページに移っていることがあるので、ここで覚える
    const tabs = await chrome.tabs.query({}).catch(() => []);
    const [active] = await chrome.tabs.query({ active: true, lastFocusedWindow: true }).catch(() => []);
    decision.ai = true;
    decision.page = pageOf(tabs, item.referrer, active);
  }
  await chrome.storage.session.set({ [pendingKey(item.id)]: decision });
  // 判定している間にキャンセルされていたら、残さない（キャンセル時の forget より後に書いてしまうため）
  const [now] = await chrome.downloads.search({ id: item.id }).catch(() => []);
  if (now?.state === 'interrupted' && now.error === 'USER_CANCELED') {
    await forget(item.id);
    return null;
  }
  return decision;
}

chrome.downloads.onChanged.addListener((delta) => {
  const state = delta.state?.current;
  // 中断（interrupted）では判定を消さない：再開して完了したときにも振り分けるため。
  // ただしキャンセルされたものは再開されないので消す（更新の「処理中」に数え続けないように）。
  if (state === 'complete') handleComplete(delta.id).catch((e) => console.error('handleComplete failed', e));
  else if (state === 'interrupted' && delta.error?.current === 'USER_CANCELED') forget(delta.id);
});
chrome.downloads.onErased.addListener((id) => forget(id));

async function forget(id) {
  decisions.delete(id);
  await chrome.storage.session.remove(pendingKey(id));
}

async function getDecision(id) {
  let d = decisions.has(id) ? await decisions.get(id) : undefined;
  if (d === undefined) d = (await chrome.storage.session.get(pendingKey(id)))[pendingKey(id)];
  return d || null;
}

const running = new Set(); // 同じダウンロードを二重に処理しない（更新はこれが空になるまで待つ）

async function handleComplete(id) {
  if (running.has(id)) return;
  running.add(id);
  try {
    const decision = await getDecision(id);
    if (decision) await processDownload(id, decision);
  } finally {
    // 判定は処理が終わってから消す（途中でサービスワーカーが止まっても記録が残るように）
    running.delete(id);
    await forget(id);
  }
}

async function processDownload(id, decision) {
  const [item] = await chrome.downloads.search({ id });
  if (!item?.filename) return;
  const src = item.filename;
  const name = basename(src);
  const { dests } = await loadConfig();
  const dest = dests.find((d) => d.id === decision.destId);
  if (!dest) return;
  const os = await currentOs();
  const destDir = dest.paths?.[os];
  const base = { filename: name, site: decision.site, destId: dest.id, destName: dest.name };

  // 接続待ちにしたとき、あとで「同じファイルか」を確かめるための情報
  const extra = decision.ai ? { ai: true, page: decision.page } : {};
  const meta = { ...extra, size: item.fileSize > 0 ? item.fileSize : undefined, endTime: item.endTime ? Date.parse(item.endTime) : Date.now() };
  if (!destDir) return fail(base, src, 'NO_PATH');

  let res;
  try {
    res = await session((send) => sortIn(send, { src, ...base, ...meta }, destDir));
  } catch (e) {
    return fail(base, src, e.code, e.message, meta, e.grant);
  }
  if (res.ask) return addPick({ src, ...base, ...meta, ...res.ask });
  await saved({ src, ...base, ...meta }, res, destDir);
}

// 動かせたあとの記録と通知。job.historyId があれば、その履歴を書き換える（接続待ちだったもの）
async function saved(job, { path, sub }, destDir, { quiet = false } = {}) {
  await chrome.storage.session.remove([accessKey(destDir), accessKey('downloads')]); // 動かせた：許可の通知を忘れる
  const finalName = basename(path);
  const renamed = finalName !== job.filename ? finalName : undefined;
  const historyId = await record(job, { status: 'ok', path, sub: sub || undefined, renamed, reason: undefined, ...(job.historyId ? { movedLater: Date.now() } : {}) });
  if (quiet) return;
  await notify({
    title: `${placeName(job.destName, sub)} に保存しました`,
    message: renamed ? `${finalName}（同名ファイルがあったため名前を変更）` : finalName,
    action: { open: path, change: job.ai ? { ...baseOf(job), historyId, path } : undefined },
    buttons: job.ai ? ['フォルダを開く', '変更する'] : ['フォルダを開く'],
  });
}

const baseOf = ({ filename, site, destId, destName }) => ({ filename, site, destId, destName });

// 履歴に書く。すでに記録があれば書き換え、消去されていたら足す。履歴の id を返す
async function record(job, patch) {
  if (job.historyId && (await updateHistory(job.historyId, patch))) return job.historyId;
  return addHistory({ ...baseOf(job), ...patch });
}

/* ---------- サブフォルダへの振り分け（要件 F9） ---------- */

// 保存先に入れる。AI で分けるルールなら入れるフォルダを決めてから。
// { path, sub } 動かした ／ { ask: { folders, suggest, why } } 選んでもらう必要がある
async function sortIn(send, job, destDir) {
  if (!job.ai) return { path: (await moveIn(send, job.src, destDir)).path };
  let list;
  try {
    list = await withSync(send, 'listFolders', { destDir, src: job.src });
  } catch (e) {
    if (e.code !== 'BAD_REQUEST') throw e; // 古いヘルパーにはない：保存先の直下に入れる
    list = { folders: [] };
  }
  const { folders, more } = list;
  if (!folders.length) return { path: (await moveIn(send, job.src, destDir)).path };
  if (more || folders.length > MAX_FOLDERS) return { ask: { folders, why: 'many' } };
  let r;
  try {
    r = await classify({ filename: job.filename, page: job.page, folders });
  } catch (e) {
    console.warn('classify failed', e.message);
    return { ask: { folders, why: 'offline' } };
  }
  if (!r.sub) return { ask: { folders, why: 'unsure', suggest: r.suggest } };
  try {
    return { path: (await moveIn(send, job.src, destDir, r.sub)).path, sub: r.sub };
  } catch (e) {
    if (e.code === 'SUB_NOT_FOUND') return { ask: { folders: folders.filter((f) => f !== r.sub), why: 'unsure' } };
    throw e;
  }
}

const PICK_WIN = 'pickerWin'; // 小窓のウィンドウの id（storage.session）
let pickerQueue = Promise.resolve(); // 小窓を二重に開かない

// 選んでもらうファイルを加えて、小窓を出す（開いていればその中で順に選ぶ）
async function addPick(pick) {
  await updatePicks((list) => void list.push({ id: newId(), ...pick }));
  pickerQueue = pickerQueue.then(showPicker).catch(async (e) => {
    console.error('picker failed', e);
    await flushPicks(); // 小窓を出せないときは、保存先の直下に入れる
  });
  return pickerQueue;
}

async function showPicker() {
  const { [PICK_WIN]: id } = await chrome.storage.session.get(PICK_WIN);
  if (id != null) {
    const ok = await chrome.windows.update(id, { focused: true }).then(() => true, () => false);
    if (ok) return;
  }
  const w = await chrome.windows.create({ url: chrome.runtime.getURL('picker/picker.html'), type: 'popup', width: 440, height: 640, focused: true });
  await chrome.storage.session.set({ [PICK_WIN]: w.id });
}

chrome.windows.onRemoved.addListener(async (id) => {
  const s = await chrome.storage.session.get(PICK_WIN);
  if (s[PICK_WIN] !== id) return;
  await chrome.storage.session.remove(PICK_WIN);
  await flushPicks();
});

// 処理するファイルを取る（小窓のボタンと、窓を閉じたときの処理が重ならないように印を付ける）
async function claimPick(id, { force = false } = {}) {
  let pick = null;
  await updatePicks((list) => {
    const p = list.find((x) => x.id === id);
    if (!p || (p.busy && !force)) return false;
    p.busy = true;
    pick = { ...p };
  });
  return pick;
}
const dropPick = (id) => updatePicks((list) => {
  const i = list.findIndex((x) => x.id === id);
  if (i < 0) return false;
  list.splice(i, 1);
});

// 選ばれなかったファイルを保存先の直下に入れる。boot：前回の途中で止まったものも含める（ブラウザの起動時）
async function flushPicks({ boot = false } = {}) {
  const { picks = [] } = await chrome.storage.local.get('picks');
  for (const { id } of picks) {
    const p = await claimPick(id, { force: boot });
    if (!p) continue;
    if (p.path) await dropPick(id); // 「変更する」をやめただけ：今の場所のまま
    else await finishPick(p, '', { boot });
  }
}

// 選ばれたフォルダに入れて、小窓の一覧から外す。名前が使えないなど、選び直せるときは { ok: false } を返す
async function finishPick(p, sub, { create = false, boot = false } = {}) {
  const [{ dests }, os] = await Promise.all([loadConfig(), currentOs()]);
  const destDir = dests.find((d) => d.id === p.destId)?.paths?.[os];
  const key = `pick:${p.id}`;
  running.add(key); // 移動の途中で更新しない
  try {
    if (!destDir) throw Object.assign(new Error(''), { code: 'NO_PATH' });
    const res = await session(async (send) => {
      let name = sub;
      if (create) name = (await withSync(send, 'createFolder', { destDir, sub })).name;
      const r = p.path ? await withSync(send, 'relocate', { path: p.path, destDir, sub: name }) : await moveIn(send, p.src, destDir, name);
      return { path: r.path, sub: name };
    });
    if (create) await updatePicks((list) => list.forEach((x) => x.destId === p.destId && !x.folders.includes(res.sub) && x.folders.push(res.sub)));
    if (res.sub) {
      const { recentSubs = {} } = await chrome.storage.local.get('recentSubs');
      await chrome.storage.local.set({ recentSubs: { ...recentSubs, [p.destId]: addRecent(recentSubs[p.destId], res.sub) } });
    }
    await dropPick(p.id);
    if (p.path) {
      const finalName = basename(res.path);
      await record(p, { status: 'ok', path: res.path, sub: res.sub || undefined, renamed: finalName !== p.filename ? finalName : undefined });
    } else await saved({ ...p, ai: true }, res, destDir, { quiet: boot });
    return { ok: true };
  } catch (e) {
    if (e.code === 'SUB_NOT_ALLOWED' || e.code === 'SUB_NOT_FOUND') {
      await updatePicks((list) => list.forEach((x) => x.id === p.id && delete x.busy));
      // 動かしている間に窓が閉じられていたら、選び直せないので保存先の直下に入れる
      if ((await chrome.storage.session.get(PICK_WIN))[PICK_WIN] == null) await flushPicks();
      return { ok: false, message: reasonText(e.code, e.message) };
    }
    await dropPick(p.id);
    if (p.path) {
      // ファイルは今の場所に残っている
      await notify({ title: 'フォルダを変更できませんでした', message: `${reasonText(e.code, e.message)}\n${p.filename}`, action: { open: p.path }, buttons: ['フォルダを開く'] });
    } else if (!(boot && e.code === 'SRC_NOT_FOUND')) {
      // （起動時に見つからないのは、前回の終了の直前に動かし終えていたもの）
      const { size, endTime, page } = p;
      await fail(baseOf(p), p.src, e.code, e.message, { size, endTime, page, ai: true }, e.grant, p.historyId);
    }
    return { ok: true };
  } finally {
    running.delete(key);
  }
}

// 通知の「変更する」：同じ小窓で選び直す
async function changeFolder(c) {
  try {
    const [{ dests }, os] = await Promise.all([loadConfig(), currentOs()]);
    const destDir = dests.find((d) => d.id === c.destId)?.paths?.[os];
    if (!destDir) throw Object.assign(new Error(''), { code: 'NO_PATH' });
    const { folders } = await session((send) => withSync(send, 'listFolders', { destDir }));
    await addPick({ ...c, folders, why: 'change' });
  } catch (e) {
    await notify({ title: 'フォルダを変更できませんでした', message: `${reasonText(e.code, e.message)}\n${c.filename}`, action: { open: c.path }, buttons: ['フォルダを開く'] });
  }
}

// 1 回の接続の中で「移動 →（許可リストが古ければ）同期 → 再移動」まで済ませる
const moveIn = (send, src, destDir, sub = '') => withSync(send, 'move', { src, destDir, sub });
async function withSync(send, cmd, args) {
  try {
    return await send(cmd, args);
  } catch (e) {
    if (e.code !== 'DEST_NOT_ALLOWED') throw e;
    await send('syncDestinations', { paths: await destPaths() });
    return await send(cmd, args);
  }
}

async function fail(base, src, code, detail, meta = {}, grant = false, oldId = undefined) {
  const reason = reasonText(code, detail);
  const log = (patch) => record({ ...base, historyId: oldId }, { ...patch, path: src });
  // Brave の保存ダイアログなどで、ダウンロードフォルダの外に自分で保存した：動かさない（失敗ではない）
  if (code === 'SRC_NOT_ALLOWED') {
    await log({ status: 'ok', kept: true, reason: undefined });
    return;
  }
  // 保存先が見つからないだけなら、つながるのを待つ
  if (code === 'DEST_NOT_FOUND') {
    const historyId = await log({ status: 'wait', reason: WAIT_TEXT.waiting });
    await addWaiting({ historyId, src, ...base, ...meta });
    await notify({
      title: `${base.destName} に保存できませんでした`,
      message: `${reason}\n${base.filename} はダウンロードフォルダに置いてあります。つながったら自動で移動します`,
      action: { open: src },
      buttons: ['ダウンロードフォルダを開く'],
    });
    return;
  }
  if (isNoAccess(code, detail)) {
    const why = reasonText('NO_ACCESS');
    if ((await currentOs()) === 'mac') {
      // Mac：許可されるのを待って、自動で移動する（ヘルパーが自分で macOS の確認を出している：grant）
      const historyId = await log({ status: 'wait', reason: WAIT_TEXT.access, access: true });
      await addWaiting({ historyId, src, ...base, ...meta, access: true });
      if (grant) {
        // 確認が出なかったとき（以前に拒否した など）のために「許可する」も残す
        await notify({
          title: `${base.destName} に保存するには、Mac の許可が必要です`,
          message: `「shimau ヘルパー」がフォルダにアクセスする確認を出しました。「許可」を押すと、${base.filename} を自動で移動します（確認が出ないときは「許可する」）`,
          action: { grant: true, open: src },
          buttons: ['許可する', 'ダウンロードフォルダを開く'],
        });
      } else {
        await notifyNoAccess(base.destName, `${base.filename} は、許可されたら自動で移動します`, src);
      }
      return;
    }
    await log({ status: 'fail', reason: detail ? `${why}（${detail}）` : why });
    await notifyNoAccess(base.destName, `${base.filename} はダウンロードフォルダに残しました`, src);
    return;
  }
  await log({ status: 'fail', reason });
  await notify({
    title: `${base.destName} に保存できませんでした`,
    message: `${reason}\n${base.filename} はダウンロードフォルダに残しました`,
    action: { open: src },
    buttons: ['ダウンロードフォルダを開く'],
  });
}

// フォルダを開く許可がないときの通知。Mac では「許可する」でヘルパーをアプリとして開き、macOS の確認を出す
async function notifyNoAccess(destName, tail, src) {
  const why = reasonText('NO_ACCESS');
  if ((await currentOs()) === 'mac') {
    await notify({
      title: `${destName} に保存できませんでした`,
      message: `${why}\n「許可する」を押して、Mac の確認で許可してください。${tail}`,
      action: { grant: true, open: src },
      buttons: ['許可する', 'ダウンロードフォルダを開く'],
    });
  } else {
    await notify({
      title: `${destName} に保存できませんでした`,
      message: `${why}（フォルダのアクセス権を確認してください）\n${tail}`,
      action: { open: src },
      buttons: ['ダウンロードフォルダを開く'],
    });
  }
}

// ヘルパーをアプリとして開いて、macOS の許可の確認を出す（古いヘルパーには無いので、入れ直しを案内する）
async function requestAccess() {
  try {
    await call('requestAccess');
  } catch (e) {
    const old = e.code === 'BAD_REQUEST' || e.code === 'NOT_INSTALLED';
    await notify({
      title: old ? 'ヘルパーを入れ直してください' : '許可の確認を出せませんでした',
      message: old
        ? 'このヘルパーは Mac の許可に対応していない古い版です。設定画面の「ヘルパー」から新しいヘルパーをダウンロードして、開いてください'
        : reasonText(e.code, e.message),
      action: { url: chrome.runtime.getURL('options/options.html#helper') },
      buttons: [],
    });
  }
}

/* ---------- 接続待ち ---------- */

// 待っているファイルがある間だけ、1 分ごとに確認する
async function syncRetryAlarm(list) {
  const waiting = list || (await chrome.storage.local.get('waiting')).waiting || [];
  const alarm = await chrome.alarms.get(RETRY_ALARM);
  if (waiting.length && !alarm) await chrome.alarms.create(RETRY_ALARM, { delayInMinutes: 1, periodInMinutes: 1 });
  if (!waiting.length && alarm) await chrome.alarms.clear(RETRY_ALARM);
}

let retrying = null;

// 許可がない保存先の通知は 1 回だけ（storage.session に覚える：サービスワーカーが止まっても忘れない。移動できたら忘れる）
const accessKey = (dir) => `noaccess:${dir}`;
async function notifyNoAccessOnce(dir, destName, tail, src) {
  const k = accessKey(dir);
  if ((await chrome.storage.session.get(k))[k]) return;
  await chrome.storage.session.set({ [k]: true });
  await notifyNoAccess(destName, tail, src);
}
function retryWaiting() {
  retrying ||= doRetry()
    .catch((e) => console.warn('retryWaiting failed', e))
    .finally(() => (retrying = null));
  return retrying;
}

async function doRetry() {
  const [{ waiting = [] }, { dests }, os] = await Promise.all([chrome.storage.local.get('waiting'), loadConfig(), currentOs()]);
  if (!waiting.length) return;
  const { expired, orphan, byDir } = planRetry(waiting, dests, os);
  for (const w of expired) await resolveWaiting(w, { status: 'fail', reason: WAIT_TEXT.expired });
  for (const w of orphan) await resolveWaiting(w, { status: 'fail', reason: WAIT_TEXT.destRemoved });
  if (!byDir.size) return;

  const moved = new Map(); // 保存先の名前 → [{ name, path }]
  try {
    await session(async (send) => {
      // ダウンロードフォルダから消えた・別のファイルに変わったものは待つのをやめる（古いヘルパーには checkFiles がない）
      const all = [...byDir.values()].flat();
      const files = await send('checkFiles', { paths: all.map((w) => w.src) }).then((r) => r.result, () => null);
      const dropped = new Set();
      let asked = false;
      if (files) {
        for (const w of all) {
          const st = sameFile(w, files[w.src]);
          if (st === 'same') continue;
          if (st === 'unknown') {
            // 調べられない（許可がない）：消えたことにはせず、今回は動かさない。ヘルパーに確認を出させる（10 分に 1 回まで）
            dropped.add(w.historyId);
            if (!asked && os === 'mac') {
              asked = true;
              await send('checkAccess').catch(() => {});
            }
            await notifyNoAccessOnce('downloads', w.destName, `${w.filename} は、許可されたら移動します`, w.src);
            continue;
          }
          dropped.add(w.historyId);
          await resolveWaiting(w, { status: 'fail', reason: st === 'gone' ? WAIT_TEXT.gone : WAIT_TEXT.replaced });
        }
      }
      const dirs = await send('checkPaths', { paths: [...byDir.keys()] });
      for (const [dir, list] of byDir) {
        if (!dirs.result?.[dir]) continue; // まだつながっていない
        for (const w of list) {
          if (dropped.has(w.historyId)) continue;
          // 確認している間に「待つのをやめる」が押されていたら動かさない
          const { waiting: now = [] } = await chrome.storage.local.get('waiting');
          if (!now.some((x) => x.historyId === w.historyId)) continue;
          try {
            const res = await sortIn(send, w, dir);
            if (res.ask) {
              // 選んでもらう：接続待ちから外す（履歴は、入れたあとに書き換える）
              await updateWaiting((l) => {
                const i = l.findIndex((x) => x.historyId === w.historyId);
                if (i < 0) return false;
                l.splice(i, 1);
              });
              await addPick({ ...w, ...res.ask });
              continue;
            }
            await chrome.storage.session.remove([accessKey(dir), accessKey('downloads')]); // 動かせた：許可の通知を忘れる
            const finalName = basename(res.path);
            await resolveWaiting(w, {
              status: 'ok',
              path: res.path,
              sub: res.sub,
              reason: undefined,
              renamed: finalName !== w.filename ? finalName : undefined,
              movedLater: Date.now(),
            });
            const key = w.destName;
            if (!moved.has(key)) moved.set(key, []);
            moved.get(key).push({ name: finalName, path: res.path, access: !!w.access });
          } catch (e) {
            if (e.code === 'NOT_CONNECTED') throw e;
            if (e.code === 'DEST_NOT_FOUND') break; // また外れた：次の確認で
            if (isNoAccess(e.code, e.message)) {
              // 許可がない：待ち続けて、許可されたら次の確認で動かす。案内はこの保存先につき 1 回
              await notifyNoAccessOnce(dir, w.destName, `${w.filename} は、許可されたら移動します`, w.src);
              break;
            }
            if (e.code === 'SRC_NOT_FOUND') await resolveWaiting(w, { status: 'fail', reason: WAIT_TEXT.gone });
            else await resolveWaiting(w, { status: 'fail', reason: reasonText(e.code, e.message) + '（ダウンロードフォルダにあります）' });
          }
        }
      }
    });
  } catch (e) {
    if (e.code !== 'NOT_CONNECTED') throw e; // ヘルパーにつながらないときは、次の確認で
  } finally {
    for (const [destName, items] of moved) {
      await notify({
        title: items.every((i) => i.access) ? `許可されたので ${destName} に移動しました` : `${destName} がつながったので移動しました`,
        message: movedMessage(items.map((i) => i.name)),
        action: { open: items[0].path },
        buttons: ['フォルダを開く'],
      });
    }
  }
}

/* ---------- アップデート ---------- */

async function checkUpdate({ manual = false } = {}) {
  let info;
  try {
    info = await session(async (send) => {
      const p = await send('ping');
      const u = await send('checkUpdate');
      // 更新できないヘルパー（配布されていない OS）は、版の比較に入れない
      return { helperVersion: u.helperUpdatable ? p.version : undefined, latest: u.latest };
    });
  } catch (e) {
    const message = updateErrorText(e.code, e.message);
    await patchUpdate({ lastCheck: Date.now(), error: { message, time: Date.now() } });
    if (manual) throw new Error(message);
    return getUpdate();
  }
  const u = await patchUpdate({ lastCheck: Date.now(), latest: info.latest, helperVersion: info.helperVersion, error: undefined });
  const v = info.latest?.version;
  if (!needsUpdate(v, extVersion(), info.helperVersion)) return u;
  if (u.auto) {
    applyUpdate({ auto: true }); // 終わるのは待たない（移動中なら待ってから更新する）
    return u;
  }
  if (!manual && u.dismissed !== v && u.notified !== v) {
    await patchUpdate({ notified: v });
    await notify({
      title: `shimau の新しい版があります（v${v}）`,
      message: 'ヘルパーと拡張機能をまとめて更新します',
      action: { update: v },
      buttons: ['更新する', 'あとで'],
    });
  }
  return u;
}

let applying = null;
function applyUpdate(opts = {}) {
  applying ||= doApply(opts).finally(() => (applying = null));
  return applying;
}

// ファイルの移動・接続待ちの確認・ダウンロード中の振り分けが終わるまで待つ（最大 10 分）。
// 読み込み直すと storage.session の判定が消えるので、振り分け待ちのダウンロードがある間も待つ。
// 中断したまま（再開されていない）のダウンロードは待たない。
async function busy() {
  if (running.size || deciding.size || retrying) return true;
  if ((await chrome.storage.local.get('picks')).picks?.length) return true; // フォルダを選んでいる途中
  const s = await chrome.storage.session.get(null);
  const ids = Object.keys(s)
    .filter((k) => k.startsWith('pending:'))
    .map((k) => Number(k.slice('pending:'.length)));
  for (const id of ids) {
    let item;
    try {
      [item] = await chrome.downloads.search({ id });
    } catch {
      return true; // 調べられないときは、処理中とみなす（判定は消さない）
    }
    if (!item) {
      await forget(id); // 履歴から消えたもの
      continue;
    }
    if (item.state !== 'interrupted') return true; // ダウンロード中・完了して振り分け中
  }
  return false;
}
// 落ち着いたら true。limitMs たっても処理中なら false（limitMs なしは落ち着くまで待つ）
async function waitIdle(limitMs = 10 * 60 * 1000) {
  const until = Date.now() + (limitMs ?? Infinity);
  while (await busy()) {
    if (Date.now() >= until) return false;
    await new Promise((r) => setTimeout(r, 2000));
  }
  return true;
}

async function doApply({ auto = false } = {}) {
  await chrome.storage.session.set({ updating: true });
  try {
    // 処理中のまま読み込み直すと、移動や振り分けが途中で切れる。そのときは今回の更新をやめる
    if (!(await waitIdle())) throw Object.assign(new Error('ダウンロードの処理中のため、更新をあとにしました'), { code: 'BUSY' });
    const r = await session((send) => send('applyUpdate', { extVersion: extVersion() }));
    const u = await getUpdate();
    const done = { version: r.version, time: Date.now(), url: u.latest?.url, ext: r.extension?.status, helper: r.helper?.status };
    if (r.extension?.status === 'updated') {
      // 読み込み直したあと（onInstalled）に「更新しました」を出す
      await patchUpdate({ done: { ...done, notice: true }, error: undefined, dismissed: undefined, helperVersion: helperAfter(r, u) });
      // 置き換えている間に始まったダウンロードの振り分けが終わってから（ファイルはもう新しい版なので、やめずに待つ）
      await waitIdle(null);
      chrome.runtime.reload();
      return { ok: true, reloading: true };
    }
    await patchUpdate({ done: { ...done, notice: false }, error: undefined, dismissed: undefined, helperVersion: helperAfter(r, u) });
    const note = EXT_NOTE[r.extension?.status];
    await notify({
      title: r.helper?.status === 'updated' ? `ヘルパーを v${r.version} に更新しました` : 'shimau は最新です',
      message: note || '',
      action: { url: done.url },
      buttons: [],
    });
    return { ok: true, extension: r.extension?.status, note };
  } catch (e) {
    const message = updateErrorText(e.code, e.message);
    await patchUpdate({ error: { message, time: Date.now() } });
    await notify({
      title: '更新できませんでした',
      message: auto ? `${message}。明日もう一度確認します` : message,
      action: { retry: true },
      buttons: ['もう一度'],
    });
    return { ok: false, message };
  } finally {
    await chrome.storage.session.set({ updating: false });
  }
}

// 更新後のヘルパーの版（更新できないヘルパーは比較に入れない）
function helperAfter(r, u) {
  if (r.helper?.status === 'unsupported') return undefined;
  return r.helperVersion || u.helperVersion;
}

const EXT_NOTE = {
  dev: '拡張機能は開発用のフォルダ（git）から読み込まれているため、更新していません',
  notFound: '拡張機能のフォルダが見つからないため、拡張機能は更新していません。GitHub から新しい版を入れてください',
  error: '拡張機能のファイルを置き換えられませんでした。GitHub から新しい版を入れてください',
};

// 読み込み直したあとに「更新しました」を出す
async function noticeUpdated() {
  const u = await getUpdate();
  if (!u.done?.notice) return;
  await patchUpdate({ done: { ...u.done, notice: false } });
  if (u.done.version !== extVersion()) return;
  await notify({
    title: `v${u.done.version} に更新しました`,
    message: 'クリックで変更点を開きます',
    action: { url: u.done.url },
    buttons: [],
  });
}

async function syncUpdateAlarm() {
  if (!(await chrome.alarms.get(UPDATE_ALARM))) {
    await chrome.alarms.create(UPDATE_ALARM, { delayInMinutes: 1, periodInMinutes: CHECK_MINUTES });
  }
  // ブラウザを毎日閉じる人のために、起動時にも 1 日たっていれば確認する
  const u = await getUpdate();
  if (!u.lastCheck || Date.now() - u.lastCheck > CHECK_MINUTES * 60 * 1000) checkUpdate().catch(() => {});
}

// 画面（ポップアップ・設定）からの依頼
// 接続待ちの取り消しもここで行う（書き換えをバックグラウンドの 1 か所にまとめ、画面との書き込みの取り合いを避ける）
chrome.runtime.onMessage.addListener((msg, sender, reply) => {
  if (sender.id !== chrome.runtime.id || typeof msg?.type !== 'string') return;
  const run = {
    'waiting:cancel': async () => {
      const { waiting = [] } = await chrome.storage.local.get('waiting');
      const w = waiting.find((x) => x.historyId === msg.historyId);
      if (!w) return { ok: true, found: false };
      await cancelWaiting(w);
      return { ok: true, found: true, filename: w.filename };
    },
    // 小窓：sub に入れる（空なら保存先の直下）。create なら作ってから
    'pick:choose': async () => {
      const p = await claimPick(msg.id);
      return p ? finishPick(p, String(msg.sub || ''), { create: !!msg.create }) : { ok: true };
    },
    'update:check': () => checkUpdate({ manual: true }).then((u) => ({ ok: true, update: u })),
    'update:apply': () => applyUpdate(),
    'update:dismiss': async () => {
      const u = await getUpdate();
      await patchUpdate({ dismissed: u.latest?.version });
      return { ok: true };
    },
  }[msg.type];
  if (!run) return;
  run().then(reply, (e) => reply({ ok: false, message: e.message }));
  return true; // 非同期で返す
});

chrome.alarms.onAlarm.addListener((a) => {
  if (a.name === RETRY_ALARM) retryWaiting();
  if (a.name === UPDATE_ALARM) checkUpdate().catch(() => {});
});

/* ---------- 通知 ---------- */

// action: { open: パス } フォルダを開く（change があれば 2 つ目のボタンで「変更する」）／ { update: 版 } 更新する・あとで ／ { retry } もう一度 ／ { url } ページを開く
async function notify({ title, message, action, buttons = [] }) {
  const nid = await chrome.notifications.create({
    type: 'basic',
    iconUrl: chrome.runtime.getURL('icons/icon128.png'),
    title,
    message,
    buttons: buttons.map((t) => ({ title: t })),
    priority: 0,
  });
  await chrome.storage.session.set({ [notifKey(nid)]: action || {} });
}

async function onNotification(nid, button) {
  let a = (await chrome.storage.session.get(notifKey(nid)))[notifKey(nid)] || {};
  if (typeof a === 'string') a = { open: a }; // v0.2 までの形
  chrome.notifications.clear(nid);
  if (a.grant && button !== 1) {
    await requestAccess(); // 「許可する」・通知の本体
  } else if (a.change && button === 1) {
    await changeFolder(a.change);
  } else if (a.open) {
    await call('openFolder', { path: a.open, reveal: true }).catch((e) => console.warn(e));
  } else if (a.update) {
    if (button === 1) await patchUpdate({ dismissed: a.update });
    else if (button === 0) await applyUpdate();
    else chrome.tabs.create({ url: chrome.runtime.getURL('options/options.html#helper') });
  } else if (a.retry) {
    if (button === 0) await applyUpdate();
    else chrome.tabs.create({ url: chrome.runtime.getURL('options/options.html#helper') });
  } else if (a.url) {
    chrome.tabs.create({ url: a.url });
  }
}
chrome.notifications.onButtonClicked.addListener((nid, i) => onNotification(nid, i));
chrome.notifications.onClicked.addListener((nid) => onNotification(nid, -1));
chrome.notifications.onClosed.addListener((nid) => chrome.storage.session.remove(notifKey(nid)));

/* ---------- 保存先の同期・起動時 ---------- */

// 保存先の許可リストをヘルパーに同期する（ヘルパーは登録済みの保存先にしか移動しない）
async function destPaths() {
  const [{ dests }, os] = await Promise.all([loadConfig(), currentOs()]);
  return dests.map((d) => d.paths?.[os]).filter(Boolean);
}
async function syncDestinations() {
  await call('syncDestinations', { paths: await destPaths() });
}
const syncQuietly = () => syncDestinations().catch(() => {});

chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local') return;
  if (changes.dests) syncQuietly();
  if (changes.waiting) syncRetryAlarm(changes.waiting.newValue || []);
});

function onBoot() {
  // 選ぶ前に終了したものを保存先の直下に入れてから、接続待ちを確かめる
  flushPicks({ boot: true })
    .catch((e) => console.warn('flushPicks failed', e))
    .then(() => syncRetryAlarm())
    .then(() => retryWaiting());
  syncUpdateAlarm();
}

// Mac：ヘルパーがダウンロードフォルダと保存先を開けるか確かめる。開けなければ、ヘルパーが自分から macOS の確認を出す
async function checkAccessQuietly() {
  if ((await currentOs()) !== 'mac') return;
  await call('checkAccess').catch(() => {}); // 古いヘルパー（BAD_REQUEST）・未接続は何もしない
}
// 保存先をヘルパーに同期してから、開けるか確かめる（同期前だと、新しい保存先を確かめられない）
const syncThenCheckAccess = () => syncQuietly().then(checkAccessQuietly);
chrome.runtime.onStartup.addListener(() => {
  syncThenCheckAccess();
  onBoot();
});
chrome.runtime.onInstalled.addListener(({ reason }) => {
  syncThenCheckAccess();
  onBoot();
  if (reason === chrome.runtime.OnInstalledReason.UPDATE) noticeUpdated();
  // 初めて入れたときだけ、はじめての設定を開く（更新時は開かない）
  if (reason === chrome.runtime.OnInstalledReason.INSTALL) {
    chrome.tabs.create({ url: chrome.runtime.getURL('welcome/welcome.html') });
  }
});

function basename(p) {
  return p.split(/[\\/]/).pop();
}

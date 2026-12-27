// バックグラウンド：ダウンロードを監視し、ルールに一致したものだけ完了後にヘルパーで移動する
// あわせて、保存先の接続待ち（lib/waiting.js）とアップデート（lib/update.js）を受け持つ
import { findRule, pickSourceHost } from './lib/domain.js';
import { loadConfig, addHistory, updateHistory, updateWaiting, updatePicks, waitingToPick, newId, currentOs } from './lib/store.js';
import { classify, pageOf, addRecent, placeName, MAX_FOLDERS } from './lib/subfolder.js';
import { call, session, reasonText, isNoAccess } from './lib/native.js';
import { planRetry, addWaiting, resolveWaiting, cancelWaiting, takeWaiting, movedMessage, sameFile, WAIT_TEXT, RETRY_ALARM } from './lib/waiting.js';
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
  let active = null;
  if (!item.referrer) {
    // referrer が取れないときは、今開いているタブで判定する
    [active] = await chrome.tabs.query({ active: true, lastFocusedWindow: true }).catch(() => []);
    tabUrl = active?.url || null;
  }
  const host = pickSourceHost({ referrer: item.referrer, tabUrl, finalUrl: item.finalUrl, url: item.url });
  const rule = findRule(rules, host);
  if (!rule) return null; // 一致しないダウンロードには一切介入しない
  const dest = dests.find((d) => d.id === rule.destId);
  if (!dest) return null;
  const decision = { ruleId: rule.id, destId: dest.id, site: host };
  if (rule.ai) {
    // AI に渡すページの情報は、完了するころには別のページに移っていることがあるので、ここで覚える
    const tabs = item.referrer ? await chrome.tabs.query({}).catch(() => []) : [];
    decision.ai = true;
    decision.page = pageOf({ referrer: item.referrer, tabs, active, host });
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
  const extra = decision.ai ? { ai: true, page: decision.page, ruleId: decision.ruleId } : {};
  const meta = { ...extra, size: item.fileSize > 0 ? item.fileSize : undefined, endTime: item.endTime ? Date.parse(item.endTime) : Date.now() };
  if (!destDir) return fail(base, src, 'NO_PATH');

  let res;
  try {
    res = await session(async (send) => {
      // 待っている間・選んでいる間に別のファイルに入れ替わったら動かさないように、今のファイルを覚えておく
      const info = await send('checkFiles', { paths: [src] }).then((r) => r.result?.[src], () => null);
      if (info && !info.denied) meta.file = info;
      return sortIn(send, { src, ...base, ...meta }, destDir);
    });
  } catch (e) {
    return fail(base, src, e.code, e.message, meta, e.grant);
  }
  if (res.ask) return addPick({ src, ...base, ...meta, ...res.ask });
  await saved({ src, ...base, ...meta }, res, destDir);
}

// 動かせたあとの記録と通知。job.historyId があれば、その履歴を書き換える（接続待ちだったもの）
async function saved(job, { path, sub, file }, destDir) {
  await chrome.storage.session.remove([accessKey(destDir), accessKey('downloads')]); // 動かせた：許可の通知を忘れる
  const finalName = basename(path);
  const renamed = finalName !== job.filename ? finalName : undefined;
  const historyId = await record(job, { status: 'ok', path, sub: sub || undefined, renamed, reason: undefined, ...(job.historyId ? { movedLater: Date.now() } : {}) });
  await notifySaved(job, historyId, { path, sub, file });
}

// 「〇〇 に保存しました」。AI で分けるルールなら「変更する」を付ける（file がない：フォルダを分けられない古いヘルパー）
async function notifySaved(job, historyId, { path, sub, file }) {
  const finalName = basename(path);
  const change = job.ai && file ? { ...baseOf(job), historyId, path, file } : undefined;
  await notify({
    title: `${placeName(job.destName, sub)} に保存しました`,
    message: finalName !== job.filename ? `${finalName}（同名ファイルがあったため名前を変更）` : finalName,
    action: { open: path, change },
    buttons: change ? ['フォルダを開く', '変更する'] : ['フォルダを開く'],
  });
}

const baseOf = ({ filename, site, destId, destName }) => ({ filename, site, destId, destName });

// 履歴に書く。すでに記録があれば書き換え、消去されていたら足す。履歴の id を返す
async function record(job, patch) {
  if (job.historyId && (await updateHistory(job.historyId, patch))) return job.historyId;
  return addHistory({ ...baseOf(job), ...patch });
}

/* ---------- サブフォルダへの振り分け（要件 F9） ---------- */

// 今もそのルールで AI を使ってよいか（接続を待っている間などに変えられたら、外部に送らない）
async function aiAllowed(job) {
  const { rules } = await loadConfig();
  const r = findRule(rules, job.site); // サイトの指定が変わっていることもある
  return !!r && r.id === job.ruleId && !!r.ai && r.destId === job.destId;
}

// 保存先に入れる。AI で分けるルールなら入れるフォルダを決めてから。
// { path, sub, file } 動かした ／ { ask: { folders, suggest, why, file, destDir } } 選んでもらう必要がある
// claim：動かす直前に呼ぶ。待つのをやめていたら例外にして、動かさない
async function sortIn(send, job, destDir, claim = async () => {}) {
  const put = async (sub = '', file = job.file) => {
    await claim();
    const r = await moveIn(send, job.src, destDir, sub, file);
    return { path: r.path, file: r.file, sub };
  };
  if (!job.ai || !(await aiAllowed(job))) return put();
  let list;
  try {
    list = await withSync(send, 'listFolders', { destDir, src: job.src });
  } catch (e) {
    if (e.code !== 'BAD_REQUEST') throw e;
    return put(); // 古いヘルパーにはない：保存先の直下に入れる
  }
  const { folders, more } = list;
  const file = job.file || list.file; // 小窓から接続待ちに戻ったものは、はじめに調べたファイルと比べる
  if (!folders.length) return put('', file);
  const ask = (why, extra = {}) => ({ ask: { folders, why, file, destDir, ...extra } });
  if (more || folders.length > MAX_FOLDERS) return ask('many');
  if (!(await aiAllowed(job))) return put('', file); // 送る直前にもう一度確かめる
  let r;
  try {
    r = await classify({ filename: job.filename, page: job.page, folders });
  } catch (e) {
    console.warn('classify failed', e.message);
    return ask(e.preparing ? 'preparing' : 'offline');
  }
  if (!r.sub) return ask('unsure', { suggest: r.suggest });
  try {
    return await put(r.sub, file);
  } catch (e) {
    if (e.code === 'SUB_NOT_FOUND') return ask('unsure', { folders: folders.filter((f) => f !== r.sub) });
    throw e;
  }
}

const PICK_WIN = 'pickerWin'; // 小窓のウィンドウの id（storage.session）
let pickerQueue = Promise.resolve(); // 小窓を開く・閉じるのは 1 つずつ
function inPickerQueue(fn) {
  const p = pickerQueue.then(fn);
  pickerQueue = p.catch(() => {});
  return p;
}

// 選んでもらうファイルを加えて、小窓を出す（開いていればその中で順に選ぶ）
async function addPick(pick) {
  await recovered;
  await updatePicks((list) => void list.push({ id: newId(), ...pick }));
  await openPicker();
}
const openPicker = () =>
  inPickerQueue(showPicker).catch(async (e) => {
    console.error('picker failed', e);
    await flushPicks(); // 小窓を出せないときは、保存先の直下に入れる
  });

async function pickerWindow() {
  const { [PICK_WIN]: id } = await chrome.storage.session.get(PICK_WIN);
  if (id == null) return null;
  return chrome.windows.get(id).then(() => id, () => null);
}

async function showPicker() {
  const id = await pickerWindow();
  if (id != null) return void (await chrome.windows.update(id, { focused: true }));
  const w = await chrome.windows.create({ url: chrome.runtime.getURL('picker/picker.html'), type: 'popup', width: 440, height: 640, focused: true });
  await chrome.storage.session.set({ [PICK_WIN]: w.id });
}

// 全部選び終わったら閉じる。先に id を忘れるので、閉じたときの処理は動かず、次のファイルは新しい窓で出る
const closePickerIfDone = () =>
  inPickerQueue(async () => {
    const { picks = [] } = await chrome.storage.local.get('picks');
    const id = await pickerWindow();
    if (picks.length || id == null) return;
    await chrome.storage.session.remove(PICK_WIN);
    await chrome.windows.remove(id).catch(() => {});
  });

chrome.windows.onRemoved.addListener(async (id) => {
  const s = await chrome.storage.session.get(PICK_WIN);
  if (s[PICK_WIN] !== id) return;
  await chrome.storage.session.remove(PICK_WIN);
  await recovered;
  await flushPicks();
});

// サービスワーカーが動き出すたびに、前回の途中で止まったファイルを片付ける。
// 処理中の印を外し（stale：もう動かし終えているかもしれない）、小窓がなければ保存先の直下に入れる
const recovered = (async () => {
  await updatePicks((list) => {
    if (!list.some((x) => x.busy)) return false;
    for (const x of list) if (x.busy) [x.busy, x.stale] = [undefined, true];
  });
  if ((await pickerWindow()) == null) await flushPicks();
})().catch((e) => console.warn('recover failed', e));

// 処理するファイルを取る（小窓のボタンと、窓を閉じたときの処理が重ならないように印を付ける）
async function claimPick(id) {
  let pick = null;
  await updatePicks((list) => {
    const p = list.find((x) => x.id === id);
    if (!p || p.busy) return false;
    p.busy = true;
    pick = { ...p };
  });
  return pick;
}
const patchPick = (id, patch) => updatePicks((list) => {
  const p = list.find((x) => x.id === id);
  if (!p) return false;
  Object.assign(p, patch);
});
const dropPick = (id) => updatePicks((list) => {
  const i = list.findIndex((x) => x.id === id);
  if (i < 0) return false;
  list.splice(i, 1);
});

// 選ばれなかったファイルを保存先の直下に入れる
async function flushPicks() {
  const { picks = [] } = await chrome.storage.local.get('picks');
  for (const { id } of picks) {
    const p = await claimPick(id);
    if (!p) continue;
    if (p.path) {
      await settleMoved(p); // 途中で止まっていなければ「変更する」をやめただけ：今の場所のまま
      await dropPick(id);
    } else await finishPick(p, '');
  }
}

// 前回、動かし終えた直後に止まっていたら、履歴だけ仕上げて true（元の場所にまだあれば、動かしていない）
async function settleMoved(p) {
  if (!p.stale || !p.target || !p.file) return false;
  const src = p.path || p.src;
  const path = await session(async (send) => {
    if ((await send('checkFiles', { paths: [src] })).result?.[src]) return '';
    return (await send('findMoved', { src, destDir: p.target.destDir, sub: p.target.sub, file: p.file })).path; // 連番が付いていることもある
  }).catch(() => '');
  if (!path) return false;
  const name = basename(path);
  await record(p, { status: 'ok', path, sub: p.target.sub || undefined, renamed: name !== p.filename ? name : undefined, reason: undefined });
  return true;
}

// 選ばれたフォルダに入れて、小窓の一覧から外す。選び直せるときは { ok: false } を返す
async function finishPick(p, sub, { create = false, chosen = false } = {}) {
  const [{ dests }, os] = await Promise.all([loadConfig(), currentOs()]);
  const destDir = dests.find((d) => d.id === p.destId)?.paths?.[os];
  const key = `pick:${p.id}`;
  running.add(key); // 移動の途中で更新しない
  try {
    if (!destDir) throw Object.assign(new Error(''), { code: 'NO_PATH' });
    if (chosen && destDir !== p.destDir) {
      // 選んでいる間に、保存先のフォルダが設定で変えられた：新しい候補で選び直してもらう
      const { folders } = await session((send) => withSync(send, 'listFolders', { destDir }));
      await patchPick(p.id, { busy: undefined, folders, destDir, suggest: undefined });
      return { ok: false, message: '保存先のフォルダが変更されました。もう一度選んでください' };
    }
    const res = await session(async (send) => {
      let name = sub;
      if (create) name = (await withSync(send, 'createFolder', { destDir, sub })).name;
      await patchPick(p.id, { target: { destDir, sub: name } }); // 途中で止まったときに確かめる場所
      const r = p.path
        ? await withSync(send, 'relocate', { path: p.path, destDir, sub: name, file: p.file })
        : await moveIn(send, p.src, destDir, name, p.file);
      return { path: r.path, file: r.file, sub: name };
    });
    if (create) await updatePicks((list) => list.forEach((x) => x.destId === p.destId && !x.folders.includes(res.sub) && x.folders.push(res.sub)));
    if (res.sub) {
      const { recentSubs = {} } = await chrome.storage.local.get('recentSubs');
      await chrome.storage.local.set({ recentSubs: { ...recentSubs, [p.destId]: addRecent(recentSubs[p.destId], res.sub) } });
    }
    if (p.path) {
      const finalName = basename(res.path);
      await record(p, { status: 'ok', path: res.path, sub: res.sub || undefined, renamed: finalName !== p.filename ? finalName : undefined });
    } else await saved({ ...p, ai: true }, res, destDir);
    await dropPick(p.id);
    return { ok: true };
  } catch (e) {
    if (e.code === 'SUB_NOT_ALLOWED' || e.code === 'SUB_NOT_FOUND') {
      await patchPick(p.id, { busy: undefined });
      // 動かしている間に窓が閉じられていたら、選び直せないので保存先の直下に入れる
      if ((await pickerWindow()) == null) await flushPicks();
      return { ok: false, message: reasonText(e.code, e.message) };
    }
    if (e.code === 'SRC_NOT_FOUND' && (await settleMoved(p))) {
      // 動かし終えていた
    } else if (p.path) {
      // ファイルは今の場所に残っている
      await notify({ title: 'フォルダを変更できませんでした', message: `${reasonText(e.code, e.message)}\n${p.filename}`, action: { open: p.path }, buttons: ['フォルダを開く'] });
    } else {
      const { size, endTime, page, ruleId, file } = p;
      await fail(baseOf(p), p.src, e.code, e.message, { size, endTime, page, ruleId, file, ai: true }, e.grant, p.historyId);
    }
    await dropPick(p.id);
    return { ok: true };
  } finally {
    running.delete(key);
    await closePickerIfDone();
  }
}

// 通知の「変更する」：同じ小窓で選び直す
async function changeFolder(c) {
  try {
    const [{ dests }, os] = await Promise.all([loadConfig(), currentOs()]);
    const destDir = dests.find((d) => d.id === c.destId)?.paths?.[os];
    if (!destDir) throw Object.assign(new Error(''), { code: 'NO_PATH' });
    const { folders } = await session((send) => withSync(send, 'listFolders', { destDir }));
    await addPick({ ...c, folders, destDir, why: 'change' });
  } catch (e) {
    await notify({ title: 'フォルダを変更できませんでした', message: `${reasonText(e.code, e.message)}\n${c.filename}`, action: { open: c.path }, buttons: ['フォルダを開く'] });
  }
}

// 1 回の接続の中で「移動 →（許可リストが古ければ）同期 → 再移動」まで済ませる
// file：選ぶ前の大きさと更新時刻。違っていたら別のファイルなので、ヘルパーが断る（SRC_CHANGED）
const moveIn = (send, src, destDir, sub = '', file = undefined) => withSync(send, 'move', { src, destDir, sub, file });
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
const movingWaits = new Set(); // 動かし始めた接続待ち（取り消しと重ならないように）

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
            const res = await sortIn(send, w, dir, async () => {
              movingWaits.add(w.historyId); // 先に印を付けてから確かめる（この後の取り消しは断る）
              let found = false;
              await updateWaiting((l) => ((found = l.some((x) => x.historyId === w.historyId)), false));
              if (!found) throw Object.assign(new Error(''), { code: 'CANCELED' });
            });
            if (res.ask) {
              // 選んでもらう（待つのをやめていたら何もしない）。履歴は、入れたあとに書き換える
              await recovered;
              if (await waitingToPick(w.historyId, { ...w, ...res.ask, id: newId() })) await openPicker();
              continue;
            }
            await chrome.storage.session.remove([accessKey(dir), accessKey('downloads')]); // 動かせた：許可の通知を忘れる
            const finalName = basename(res.path);
            const historyId = await resolveWaiting(w, {
              status: 'ok',
              path: res.path,
              sub: res.sub || undefined,
              reason: undefined,
              renamed: finalName !== w.filename ? finalName : undefined,
              movedLater: Date.now(),
            });
            if (w.ai && res.file) {
              await notifySaved(w, historyId, res); // 1 件ずつ「変更する」を付ける
              continue;
            }
            const key = w.destName;
            if (!moved.has(key)) moved.set(key, []);
            moved.get(key).push({ name: finalName, path: res.path, access: !!w.access });
          } catch (e) {
            if (e.code === 'CANCELED') continue;
            if (e.code === 'NOT_CONNECTED') throw e;
            if (e.code === 'DEST_NOT_FOUND') break; // また外れた：次の確認で
            if (isNoAccess(e.code, e.message)) {
              // 許可がない：待ち続けて、許可されたら次の確認で動かす。案内はこの保存先につき 1 回
              await notifyNoAccessOnce(dir, w.destName, `${w.filename} は、許可されたら移動します`, w.src);
              break;
            }
            if (e.code === 'SRC_CHANGED') await resolveWaiting(w, { status: 'fail', reason: WAIT_TEXT.replaced });
            else if (e.code === 'SRC_NOT_FOUND') await resolveWaiting(w, { status: 'fail', reason: WAIT_TEXT.gone });
            else await resolveWaiting(w, { status: 'fail', reason: reasonText(e.code, e.message) + '（ダウンロードフォルダにあります）' });
          } finally {
            movingWaits.delete(w.historyId);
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
      const u = await send('checkUpdate', { extVersion: extVersion() });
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

// 拡張機能のフォルダがわかっているか。わからなければ選んでもらう（ヘルパーが覚えるので、はじめの 1 回だけ）。
// 選ぶのをやめたら false
async function knowFolder(auto) {
  try {
    const { found } = await session((send) => send('findExtension', { extVersion: extVersion() }));
    if (found) return true;
  } catch (e) {
    if (e.code === 'BAD_REQUEST') return true; // 古いヘルパー：そのまま更新してみる
    throw e;
  }
  if (auto) throw Object.assign(new Error(''), { code: 'NEED_FOLDER' }); // 使っている途中に、急に選ぶ画面を出さない
  return !!(await session((send) => send('pickExtension', { extVersion: extVersion() }))).path;
}

async function doApply({ auto = false } = {}) {
  await chrome.storage.session.set({ updating: true });
  try {
    // 処理中のまま読み込み直すと、移動や振り分けが途中で切れる。そのときは今回の更新をやめる
    if (!(await waitIdle())) throw Object.assign(new Error('ダウンロードの処理中のため、更新をあとにしました'), { code: 'BUSY' });
    if (!(await knowFolder(auto))) return { ok: false, message: '更新をやめました' };
    const r = await session((send) => send('applyUpdate', { extVersion: extVersion() }));
    const u = await getUpdate();
    const done = { version: r.version, time: Date.now(), url: u.latest?.url, ext: r.extension?.status, helper: r.helper?.status };
    // current：ファイルはもう新しいのに、まだ読み込み直していない
    if (r.extension?.status === 'updated' || (r.extension?.status === 'current' && needsUpdate(r.version, extVersion()))) {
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
      message: auto && e.code !== 'NEED_FOLDER' ? `${message}。明日もう一度確認します` : message,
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
  // 新しい版で動き始めたことをヘルパーに伝える（途中で失敗したときのための記録を消す）
  await session((send) => send('findExtension', { extVersion: extVersion() })).catch(() => {});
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
      // 外せたときだけ取り消しにする（動かし始めた・小窓に移ったものは取り消せない）
      if (!(await takeWaiting(w.historyId, () => !movingWaits.has(w.historyId)))) return { ok: true, found: false, moving: true };
      await cancelWaiting(w);
      return { ok: true, found: true, filename: w.filename };
    },
    // 小窓：sub に入れる（空なら保存先の直下）。create なら作ってから
    'pick:choose': async () => {
      await recovered;
      const p = await claimPick(msg.id);
      return p ? finishPick(p, String(msg.sub || ''), { create: !!msg.create, chosen: true }) : { ok: true };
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
  // 選ぶ前に終了したものを片付けてから（recovered）、接続待ちを確かめる
  recovered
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
  // ヘルパーの設定ファイルへの書き込みが重ならないように、同期が終わってから
  const synced = syncThenCheckAccess();
  onBoot();
  if (reason === chrome.runtime.OnInstalledReason.UPDATE) synced.then(noticeUpdated);
  // 初めて入れたときだけ、はじめての設定を開く（更新時は開かない）
  if (reason === chrome.runtime.OnInstalledReason.INSTALL) {
    chrome.tabs.create({ url: chrome.runtime.getURL('welcome/welcome.html') });
  }
});

function basename(p) {
  return p.split(/[\\/]/).pop();
}

// ネイティブヘルパーとの通信（Native Messaging）
// sendNativeMessage はメッセージごとにヘルパーを起動して終了させるので、常駐しない。

export const HOST_NAME = 'com.shimau.helper';

export class HelperError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

/**
 * ヘルパーに 1 回だけつないで、続けて何個でもコマンドを送る。
 * connectNative の接続中はサービスワーカーが止まらないので、大きいファイルのコピーでも途中で切れない。
 * fn が終わったら切断し、ヘルパーは終了する（常駐しない）。
 */
export async function session(fn) {
  let port;
  try {
    port = chrome.runtime.connectNative(HOST_NAME);
  } catch (e) {
    throw new HelperError('NOT_CONNECTED', e?.message || 'ヘルパーに接続できません');
  }
  const waiting = []; // ヘルパーは届いた順に 1 つずつ返す
  let closed = null;
  port.onMessage.addListener((m) => waiting.shift()?.resolve(m));
  port.onDisconnect.addListener(() => {
    closed = new HelperError('NOT_CONNECTED', chrome.runtime.lastError?.message || 'ヘルパーとの接続が切れました');
    while (waiting.length) waiting.shift().reject(closed);
  });
  const send = (cmd, args = {}) =>
    new Promise((resolve, reject) => {
      if (closed) return reject(closed);
      waiting.push({ resolve, reject });
      try {
        port.postMessage({ cmd, ...args });
      } catch (e) {
        waiting.pop();
        reject(new HelperError('NOT_CONNECTED', e?.message || 'ヘルパーに送れません'));
      }
    }).then(check);
  try {
    return await fn(send);
  } finally {
    if (!closed) port.disconnect();
  }
}

function check(res) {
  if (!res) throw new HelperError('NOT_CONNECTED', 'ヘルパーから応答がありません');
  if (!res.ok) {
    const e = new HelperError(res.code || 'ERROR', res.message || '不明なエラー');
    if (res.grant) e.grant = true; // Mac：ヘルパーが自分で許可の確認を出した
    throw e;
  }
  return res;
}

/** コマンドを 1 つだけ送る。失敗時は HelperError（code: NOT_CONNECTED / ヘルパー側のコード）。 */
export const call = (cmd, args = {}) => session((send) => send(cmd, args));

/** 接続確認。{ connected, version, os, arch } */
export async function ping() {
  try {
    const r = await call('ping');
    return { connected: true, version: r.version, os: r.os, arch: r.arch };
  } catch (e) {
    return { connected: false, error: e.message };
  }
}

/** ヘルパーのエラーコード → 画面に出す日本語 */
const REASONS = {
  NOT_CONNECTED: 'ヘルパーに接続できません',
  DEST_NOT_FOUND: '保存先が見つかりません（未接続・同期停止の可能性）',
  DEST_NOT_ALLOWED: '保存先がヘルパーに登録されていません',
  SRC_NOT_ALLOWED: 'ダウンロードフォルダ以外のファイルは移動できません',
  SRC_NOT_FOUND: 'ダウンロードしたファイルが見つかりません',
  NO_PATH: 'この PC 用の保存先パスが未設定です',
  NO_ACCESS: 'ヘルパーにフォルダを開く許可がありません',
  COPY_FAILED: 'コピーに失敗しました',
  SRC_CHANGED: '別のファイルに変わっていたため、動かしませんでした',
  SUB_NOT_FOUND: '選んだフォルダが見つかりません',
  SUB_NOT_ALLOWED: 'このフォルダ名は使えません',
};

// 詳しい理由（ヘルパーのメッセージ）も添える種類。原因が 1 つに決まらないもの
const WITH_DETAIL = new Set(['COPY_FAILED', 'ERROR']);

export function reasonText(code, fallback) {
  const base = REASONS[code];
  if (!base) return fallback || '移動に失敗しました';
  return WITH_DETAIL.has(code) && fallback ? `${base}（${fallback}）` : base;
}

/**
 * OS に止められて開けない（Mac のプライバシーの許可がない）エラーか。
 * v0.3.1 までのヘルパーは NO_ACCESS を返さず、COPY_FAILED に「operation not permitted」を入れる
 */
export function isNoAccess(code, detail) {
  return code === 'NO_ACCESS' || (code === 'COPY_FAILED' && /operation not permitted|permission denied/i.test(detail || ''));
}

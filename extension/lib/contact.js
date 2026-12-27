// お問い合わせ：受け口（contact-form/Code.js、Google Apps Script）に送り、Google フォームの回答として登録する

const API = 'https://script.google.com/macros/s/AKfycbzDKopTT1gY_a9_NFMXYHFTKT9QCZbXrRedVylO8QsmNyprRJJCtHuRB59BepAqL2OtEw/exec';
const FORM = 'https://docs.google.com/forms/d/e/1FAIpQLSd85N8TrcGItE4fhjlVoiSOCuPMmo55b5i9ymCmVuRa6XFKRQ/viewform';
const ENTRY = { kind: 'entry.1215432136', body: 'entry.604880998', email: 'entry.480572296', env: 'entry.1387244727' };

/** 種類（label はフォームの選択肢と一字一句同じにする） */
export const CONTACT_KIND = {
  bug: { label: '不具合の報告', hint: '何をしたときに、どうなったかを書いてください' },
  idea: { label: '機能の要望', hint: 'ほしい機能や、使いにくいところを書いてください' },
  help: { label: '使い方の質問', hint: '困っていることを書いてください' },
};
/** 文字数の上限（受け口と同じ） */
export const CONTACT_MAX = { email: 254, body: 2000 };

/** 動作環境の文。ルール・保存先・ファイル名など、利用者の情報は入れない */
export function envText({ extension, helper, os, userAgent = '' }) {
  const h = helper?.connected ? `${helper.version}（${helper.os}/${helper.arch}）` : helper?.pending ? '確認中' : '未接続';
  const chromium = userAgent.match(/Chrome\/(\d+)/)?.[1] || '不明';
  return [`拡張機能 ${extension}`, `ヘルパー ${h}`, `OS ${os}`, `Chromium ${chromium}`].join('\n');
}

/** 足りないところ → { body: '…', email: '…' }。なければ空 */
export function checkContact({ body, email }) {
  const e = {};
  if (!body.trim()) e.body = '内容を書いてください';
  if (!email.trim()) e.email = 'メールアドレスを書いてください';
  else if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim())) e.email = 'メールアドレスの形を確かめてください';
  return e;
}

/** 送れたら true。id は送り直しても同じものを使う（受け口が二重の登録を防ぐ） */
export async function sendContact({ id, kind, email, body, env }, fetchFn = fetch) {
  try {
    const r = await fetchFn(API, {
      method: 'POST',
      credentials: 'omit',
      headers: { 'Content-Type': 'text/plain;charset=utf-8' }, // 事前確認（プリフライト）に Apps Script が答えられないため
      body: JSON.stringify({ id, kind: CONTACT_KIND[kind].label, email: email.trim(), body: body.trim(), env }),
      signal: AbortSignal.timeout(30000),
    });
    return r.ok && (await r.json()).ok === true;
  } catch {
    return false;
  }
}

/** 送れなかったとき用：書いた内容を入れたフォームの URL。長すぎて開けないときは内容を省く（withBody: false） */
export function formUrl({ kind, email, body, env }) {
  const make = (b) => {
    const u = new URL(FORM);
    u.searchParams.set('usp', 'pp_url');
    for (const [k, v] of Object.entries({ kind: CONTACT_KIND[kind].label, email, body: b, env })) if (v) u.searchParams.set(ENTRY[k], v);
    return u.href;
  };
  const url = make(body);
  return url.length <= 6000 ? { url, withBody: true } : { url: make(''), withBody: false };
}

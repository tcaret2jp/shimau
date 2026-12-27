// お問い合わせフォーム（Google フォーム）の、入力済み URL を作る
// フォームは contact-form/Code.js で作った。欄を作り直したら entry の番号も差し替える

const FORM = 'https://docs.google.com/forms/d/e/1FAIpQLSd85N8TrcGItE4fhjlVoiSOCuPMmo55b5i9ymCmVuRa6XFKRQ/viewform';
const ENTRY_KIND = 'entry.1215432136';
const ENTRY_ENV = 'entry.1387244727';

/** 種類 → フォームの選択肢（フォーム側と一字一句同じにする） */
export const CONTACT_KIND = { bug: '不具合の報告', idea: '機能の要望', help: '使い方の質問' };

/** 動作環境の文。ルール・保存先・ファイル名など、利用者の情報は入れない */
export function envText({ extension, helper, os, userAgent = '' }) {
  const h = helper?.connected ? `${helper.version}（${helper.os}/${helper.arch}）` : helper?.pending ? '確認中' : '未接続';
  const chromium = userAgent.match(/Chrome\/(\d+)/)?.[1] || '不明';
  return [`拡張機能 ${extension}`, `ヘルパー ${h}`, `OS ${os}`, `Chromium ${chromium}`].join('\n');
}

export function contactUrl(kind, env) {
  const u = new URL(FORM);
  u.searchParams.set('usp', 'pp_url');
  u.searchParams.set(ENTRY_KIND, CONTACT_KIND[kind]);
  u.searchParams.set(ENTRY_ENV, env);
  return u.href;
}

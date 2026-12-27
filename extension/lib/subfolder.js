// サブフォルダへの自動振り分け（要件 F9）
//
// 1 つのサイトに全教科の資料が集まる大学ポータルのような場所で、保存先の中の教科フォルダまで分ける。
// 判定は中継サーバー（api/extension/subfolder.mjs）を通して AI「Jev」に頼む。API キーはサーバーだけにあり、ここには入れない。

export const API = 'https://shimau.vercel.app/extension/api/subfolder';
export const MAX_FOLDERS = 255; // Jev の選択肢の上限
const RECENT = 5;

/** ページの URL のうち送ってよい部分だけ（? と # 以降、;jsessionid= などを除く）。http/https 以外は空 */
export function cleanUrl(url) {
  try {
    const u = new URL(url);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return '';
    return u.origin + u.pathname.replace(/;[^/]*/g, '');
  } catch {
    return '';
  }
}

/** ダウンロードを始めたページに合うタブ。開いているタブを優先する */
export function pageOf(tabs, referrer, active) {
  const want = cleanUrl(referrer);
  if (!want) return { title: active?.title || '', url: cleanUrl(active?.url) };
  const host = new URL(want).host;
  const same = (t) => cleanUrl(t?.url) === want;
  const sameHost = (t) => {
    const u = cleanUrl(t?.url);
    return !!u && new URL(u).host === host;
  };
  const tab = [active].find(same) || tabs.find(same) || [active].find(sameHost);
  return { title: tab?.title || '', url: want };
}

/**
 * AI に聞く。{ sub: 名前 } 自信あり ／ { suggest: 名前 } 自信なし。失敗は例外。
 * 送るのはファイル名・ページのタイトルと URL・フォルダ名だけ（ファイルの中身は送らない）
 */
export async function classify({ filename, page, folders }, fetcher = fetch) {
  const res = await fetcher(API, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    credentials: 'omit',
    body: JSON.stringify({ filename, title: page?.title || '', url: page?.url || '', folders: folders.map((f) => f.normalize('NFC')) }),
    signal: AbortSignal.timeout(8000),
  });
  if (!res.ok) throw new Error(`status ${res.status}`);
  const { index, sure } = await res.json();
  const name = Number.isInteger(index) ? folders[index] : undefined;
  if (name === undefined) throw new Error('bad answer');
  return sure === true ? { sub: name } : { suggest: name };
}

/** 小窓に出す順：AI の候補 → 最近選んだもの → 名前の順 */
export function orderFolders(folders, suggest, recent = []) {
  const rank = (f) => (f === suggest ? -1 : recent.includes(f) ? recent.indexOf(f) : RECENT);
  return [...folders].sort((a, b) => rank(a) - rank(b) || a.localeCompare(b, 'ja', { numeric: true }));
}

export function addRecent(list = [], name) {
  return [name, ...list.filter((x) => x !== name)].slice(0, RECENT);
}

/** 「大学 › 物理学」 */
export const placeName = (destName, sub) => (sub ? `${destName} › ${sub}` : destName);

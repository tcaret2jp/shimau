// サブフォルダへの自動振り分け（要件 F9）の中継。Vercel の関数として動く。
//
// Jev の API キーを拡張機能に入れずに済むよう、ここだけに置く（環境変数 JEV_API_KEY）。
// できるのは「ファイルがどのフォルダに合うか」を聞くことだけ。質問文はここで固定し、Jev を自由には使わせない。
// 受け取った内容（ファイル名など）は保存も記録もしない。

const JEV_URL = 'https://api.typesafe.ai/v1/systemone';
const MODEL = 'jev-1.16.0';
const ORIGIN = 'chrome-extension://clnofopcnjnjgknoflaipaohdofeolng'; // manifest.json の key で決まる ID

// 自動で入れる基準。実際のファイルで試して決める（ここを変えれば、拡張機能を更新しなくても変わる）
export const SURE = { probability: 0.8, clue: 0.7 };

export const LIMIT = { body: 40_000, folders: 255, folderName: 200, folderTotal: 8000, filename: 255, title: 300, url: 500 };

const headers = {
  'Access-Control-Allow-Origin': ORIGIN,
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
  'Cache-Control': 'no-store',
  Vary: 'Origin',
};
const json = (status, body) => Response.json(body, { status, headers });

/** 受け取った内容を確かめて整える。おかしければ null */
export function parseInput(d) {
  const text = (v, max) => (typeof v === 'string' ? v.slice(0, max) : '');
  if (!d || typeof d !== 'object' || typeof d.filename !== 'string' || !d.filename) return null;
  const f = d.folders;
  if (!Array.isArray(f) || !f.length || f.length > LIMIT.folders) return null;
  if (!f.every((x) => typeof x === 'string' && x && x.length <= LIMIT.folderName)) return null;
  if (f.reduce((n, x) => n + x.length, 0) > LIMIT.folderTotal) return null;
  return { filename: text(d.filename, LIMIT.filename), title: text(d.title, LIMIT.title), url: text(d.url, LIMIT.url), folders: f };
}

export function buildRequest({ filename, title, url, folders }) {
  return {
    model: MODEL,
    state: { file_name: filename, page_title: title, page_url: url },
    questions: {
      folder: {
        type: 'choice',
        instructions:
          'A file was downloaded from the web page described in the state. Which folder should it be saved in? Folders are usually named after a course, subject or project. Judge from the file name, page title and page URL.',
        criteria: Object.fromEntries(folders.map((name, i) => [`folder_${i}`, name])),
      },
      clue: {
        type: 'noul',
        instructions: {
          question: 'Do the file name, page title or page URL contain a clear clue that the file belongs to one of `folders`?',
          folders,
        },
      },
    },
  };
}

/** Jev の答え → { index, sure }。読めなければ null */
export function readAnswer(d, count) {
  const a = d?.answers?.folder;
  const m = /^folder_(\d+)$/.exec(a?.choice);
  const p = a?.probabilities?.[a?.choice];
  const clue = d?.answers?.clue?.noul;
  if (!m || +m[1] >= count || typeof p !== 'number' || typeof clue !== 'number') return null;
  return { index: +m[1], sure: p >= SURE.probability && clue >= SURE.clue };
}

// 使いすぎの歯止め。関数の実体ごとに数えるだけなので目安。確実な上限は Vercel の Firewall と Jev の残高で決める
const PER_MINUTE = 30;
let windowStart = 0;
let hits = new Map();
export function allow(ip, now = Date.now()) {
  if (now - windowStart >= 60_000) {
    windowStart = now;
    hits = new Map();
  }
  const n = (hits.get(ip) || 0) + 1;
  hits.set(ip, n);
  return n <= PER_MINUTE;
}

export const OPTIONS = () => new Response(null, { status: 204, headers });

/** 使える状態か（設定画面の「接続を試す」） */
export const GET = () => json(200, { ready: !!process.env.JEV_API_KEY });

export async function POST(request) {
  const key = process.env.JEV_API_KEY;
  if (!key) return json(503, { error: 'not_ready' });
  if (request.headers.get('origin') !== ORIGIN) return json(403, { error: 'forbidden' });
  if (!allow(request.headers.get('x-real-ip') || 'unknown')) return json(429, { error: 'too_many' });
  let input = null;
  try {
    const body = await request.text();
    if (body.length <= LIMIT.body) input = parseInput(JSON.parse(body));
  } catch {
    // 下で 400 を返す
  }
  if (!input) return json(400, { error: 'bad_request' });
  try {
    const res = await fetch(JEV_URL, {
      method: 'POST',
      headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(buildRequest(input)),
      signal: AbortSignal.timeout(6000),
    });
    if (!res.ok) {
      console.error('jev status', res.status); // 内容は記録しない
      return json(502, { error: 'jev' });
    }
    const answer = readAnswer(await res.json(), input.folders.length);
    return answer ? json(200, answer) : json(502, { error: 'jev' });
  } catch (e) {
    console.error('jev failed', e.name);
    return json(502, { error: 'jev' });
  }
}

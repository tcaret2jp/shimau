// 小窓：AI が迷ったファイルを入れるフォルダを選ぶ（要件 F9）
// 動かすのはバックグラウンド。この窓を閉じると、残りのファイルは保存先の直下に入る（background.js の flushPicks）
import { svg, esc, paintIcons } from '../ui/parts.js';
import { orderFolders } from '../lib/subfolder.js';

const $ = (id) => document.getElementById(id);
const NOTE = {
  preparing: ['AI は準備中です', '使えるようになるまでは、ここで選んでください。'],
  offline: ['AI につながりませんでした', '今回は自分で選んでください。'],
  many: ['フォルダが多いため、AI では選べません', '今回は自分で選んでください。'],
};
let cur = null, rest = 0, recent = [], sending = false;

async function load() {
  const { picks = [], recentSubs = {} } = await chrome.storage.local.get(['picks', 'recentSubs']);
  const open = picks.filter((p) => !p.busy);
  if (!open.length) {
    // 動かしている途中のものがあれば待つ（使えない名前だったときに、選び直せるように）
    // 閉じるのはバックグラウンド。前回の窓がブラウザの再起動で復元されただけなら、ここで閉じる
    if (!picks.length && !cur) window.close();
    return;
  }
  const next = open.find((p) => p.id === cur?.id) || open[0];
  const changed = next.id !== cur?.id;
  cur = next;
  rest = open.length - 1;
  recent = recentSubs[cur.destId] || [];
  if (changed) {
    $('q').value = $('name').value = $('err').textContent = '';
    $('make').hidden = true;
  }
  render();
  if (changed) $('q').focus();
}

function render() {
  const change = !!cur.path;
  $('main').hidden = false;
  $('file').textContent = cur.filename;
  $('ask').textContent = `「${cur.destName}」のどのフォルダに${change ? '移し' : '入れ'}ますか？`;
  const note = NOTE[cur.why];
  $('note').hidden = !note;
  if (note) [$('note-t').textContent, $('note-d').textContent] = note;
  $('root').textContent = change ? '保存先の直下に移す' : '分けずに入れる';
  $('foot').textContent = (change ? '閉じると、今の場所のままにします。' : `閉じると「${cur.destName}」の直下に入れます。`) + (rest ? ` あと ${rest} 件あります。` : '');
  renderList();
}

const shown = () => {
  const q = $('q').value.normalize('NFKC').trim().toLowerCase();
  return orderFolders(cur.folders, cur.suggest, recent).filter((f) => f.normalize('NFKC').toLowerCase().includes(q));
};
function renderList() {
  $('list').innerHTML =
    shown()
      .map((f) => {
        const best = f === cur.suggest;
        const tag = best ? 'AI の候補' : recent.includes(f) ? '最近選んだ' : '';
        return `<button data-sub="${esc(f)}" class="${best ? 'best' : ''}">${svg('folder')}<span class="nm">${esc(f)}</span>${tag ? `<small>${tag}</small>` : ''}</button>`;
      })
      .join('') || '<p class="small muted" style="margin:8px 0">合うフォルダがありません</p>';
}

async function choose(sub, create = false) {
  if (sending || !cur) return;
  sending = true;
  $('main').inert = true;
  $('err').textContent = '';
  const r = await chrome.runtime.sendMessage({ type: 'pick:choose', id: cur.id, sub, create }).catch((e) => ({ ok: false, message: e.message }));
  sending = false;
  $('main').inert = false;
  if (r && !r.ok) $('err').textContent = r.message;
  await load();
}

$('list').onclick = (e) => {
  const b = e.target.closest('[data-sub]');
  if (b) choose(b.dataset.sub);
};
$('root').onclick = () => choose('');
$('q').oninput = renderList;
$('q').onkeydown = (e) => {
  // 絞り込んで 1 つになったら Enter で決める
  if (e.key === 'Enter' && !e.isComposing && $('q').value.trim() && shown().length === 1) choose(shown()[0]);
};
$('new').onclick = () => {
  $('make').hidden = !$('make').hidden;
  if (!$('make').hidden) $('name').focus();
};
$('make').onsubmit = (e) => {
  e.preventDefault();
  const n = $('name').value.normalize('NFC').trim();
  if (n) choose(n, true);
  else $('name').focus();
};
chrome.storage.onChanged.addListener((c, area) => {
  if (area === 'local' && c.picks && !sending) load();
});

paintIcons();
load();

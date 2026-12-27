// shimau のお問い合わせの受け口（ウェブアプリ）。
// 設定画面から届いた内容を確かめて、Google フォームの回答として登録する。
// 誰でも送れる URL なので、大きさと回数を制限し、フォームへの登録以外は何もしない。

const FORM_ID = '1H_AI7X4TwgLNzzqgPN4bUyww8jnH7F-r5A6tyqCJKcQ';
const KINDS = ['不具合の報告', '機能の要望', '使い方の質問'];
const MAX = { email: 254, body: 2000, env: 500 };
const MAX_PER_HOUR = 60; // 全員の合計
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const EMAIL_TITLE = 'メールアドレス';

function doGet() {
  return json_({ ok: true, ready: true });
}

function doPost(e) {
  let d;
  try {
    d = check_(JSON.parse(e.postData.contents));
  } catch (err) {
    return json_({ ok: false, code: 'BAD_REQUEST' });
  }
  // 同時に届いても、回数と二重送信を正しく数える
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(15000)) return json_({ ok: false, code: 'BUSY' });
  try {
    const cache = CacheService.getScriptCache();
    // 応答が届かず送り直されたとき、二重に登録しない
    if (cache.get('id:' + d.id)) return json_({ ok: true });
    const hour = 'n:' + Math.floor(Date.now() / 3600000);
    const n = Number(cache.get(hour) || 0);
    if (n >= MAX_PER_HOUR) return json_({ ok: false, code: 'BUSY' });
    cache.put(hour, String(n + 1), 3700);
    submit_(d);
    cache.put('id:' + d.id, '1', 21600);
    return json_({ ok: true });
  } catch (err) {
    console.error(err);
    return json_({ ok: false, code: 'ERROR' });
  } finally {
    lock.releaseLock();
  }
}

function check_(d) {
  const text = (k) => {
    const v = d[k];
    if (typeof v !== 'string' || !v.trim() || v.length > MAX[k]) throw new Error(k);
    return v.trim();
  };
  if (!KINDS.includes(d.kind)) throw new Error('kind');
  if (typeof d.id !== 'string' || !/^[\w-]{8,64}$/.test(d.id)) throw new Error('id');
  const email = text('email');
  if (!EMAIL.test(email)) throw new Error('email');
  return { id: d.id, kind: d.kind, email, body: text('body'), env: text('env') };
}

function submit_(d) {
  const form = FormApp.openById(FORM_ID);
  const [kind] = form.getItems(FormApp.ItemType.MULTIPLE_CHOICE);
  const [body, env] = form.getItems(FormApp.ItemType.PARAGRAPH_TEXT); // 並び順：内容、動作環境
  const email = emailItem_(form);
  form.createResponse()
    .withItemResponse(kind.asMultipleChoiceItem().createResponse(d.kind))
    .withItemResponse(email.createResponse(d.email))
    .withItemResponse(body.asParagraphTextItem().createResponse(d.body))
    .withItemResponse(env.asParagraphTextItem().createResponse(d.env))
    .submit();
}

/** 最初に作った「返信先（任意）」を、必須のメールアドレス欄に変える（1 回だけ） */
function emailItem_(form) {
  const item = form.getItems(FormApp.ItemType.TEXT)[0].asTextItem();
  if (item.getTitle() !== EMAIL_TITLE) {
    item.setTitle(EMAIL_TITLE)
      .setHelpText('お問い合わせへの返信に使います。')
      .setValidation(FormApp.createTextValidation().requireTextIsEmail().setHelpText('メールアドレスの形で入力してください').build())
      .setRequired(true);
  }
  return item;
}

function json_(o) {
  return ContentService.createTextOutput(JSON.stringify(o)).setMimeType(ContentService.MimeType.JSON);
}

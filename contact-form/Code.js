// shimau のお問い合わせフォームを作り、入力済み URL のひな形を返す（2 回目以降は作り直さない）
function createShimauForm() {
  const props = PropertiesService.getScriptProperties();
  const saved = props.getProperty('PREFILLED_URL');
  if (saved) {
    console.log(saved);
    return saved;
  }

  const form = FormApp.create('shimau お問い合わせ')
    .setDescription('不具合の報告・機能の要望・使い方の質問を受け付けています。')
    .setCollectEmail(false);

  const kind = form.addMultipleChoiceItem().setTitle('種類')
    .setChoiceValues(['不具合の報告', '機能の要望', '使い方の質問']).setRequired(true);
  const body = form.addParagraphTextItem().setTitle('内容').setRequired(true);
  const reply = form.addTextItem().setTitle('返信先（任意）')
    .setHelpText('返信が必要な場合だけ、メールアドレスなどを書いてください。');
  const env = form.addParagraphTextItem().setTitle('動作環境')
    .setHelpText('shimau が自動で入力します。消しても送信できます。');

  if (form.supportsAdvancedResponderPermissions()) form.setPublished(true);

  const url = form.createResponse()
    .withItemResponse(kind.createResponse('不具合の報告'))
    .withItemResponse(body.createResponse('BODY'))
    .withItemResponse(reply.createResponse('REPLY'))
    .withItemResponse(env.createResponse('ENV'))
    .toPrefilledUrl();
  props.setProperty('PREFILLED_URL', url);
  console.log(url);
  return url;
}

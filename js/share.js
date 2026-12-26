// スマホの共有ボタン（Web Share Target）や、貼りつけ・手入力から届いたデータをノートにする

const URL_RE = /https?:\/\/[^\s<>"'）」』]+/i;

export function extractUrl(...texts) {
  for (const t of texts) {
    const m = String(t || '').match(URL_RE);
    if (m) return m[0].replace(/[.,、。]+$/, '');
  }
  return '';
}

export function hostOf(url) {
  try { return new URL(url).hostname.replace(/^www\./, ''); } catch { return ''; }
}

/**
 * 共有された内容をそろえる
 * payload: { title, text, url, files: [{ name, type, blob|bytes }] }
 */
export function parseSharePayload(payload = {}) {
  const title = String(payload.title || '').trim();
  const text = String(payload.text || '').trim();
  const url = String(payload.url || '').trim() || extractUrl(text, title);
  const files = (payload.files || []).filter((f) => f && (!f.type || String(f.type).startsWith('image/')));
  let body = text;
  if (url && body) body = body.replace(url, '').replace(/[ \t]{2,}/g, ' ').trim();
  if (title && body === title) body = '';
  const type = url || files.length ? 'bookmark' : 'memo';
  let noteTitle = title;
  if (!noteTitle && url) noteTitle = hostOf(url) || url;
  if (!noteTitle && files.length) noteTitle = 'スクリーンショット';
  if (!noteTitle && body) noteTitle = body.split('\n')[0].slice(0, 40);
  return { title: noteTitle, body, url, files, type, hasContent: !!(title || text || url || files.length) };
}

/** 手入力の URL をブックマークにする */
export function bookmarkInput(url, { title = '', body = '', tags = [], tier } = {}) {
  let u = String(url || '').trim();
  if (u && !/^https?:\/\//i.test(u)) u = 'https://' + u;
  return { type: 'bookmark', url: u, title: title || hostOf(u) || u, body, tags, tier };
}

export function isValidUrl(url) {
  try { const u = new URL(url); return u.protocol === 'http:' || u.protocol === 'https:'; } catch { return false; }
}

/** クリップボードの貼りつけイベントから画像を取り出す */
export function imagesFromClipboard(clipboardData) {
  const out = [];
  if (!clipboardData) return out;
  for (const item of clipboardData.items || []) {
    if (item.kind === 'file' && String(item.type || '').startsWith('image/')) {
      const f = item.getAsFile();
      if (f) out.push(f);
    }
  }
  if (!out.length) for (const f of clipboardData.files || []) if (String(f.type || '').startsWith('image/')) out.push(f);
  return out;
}

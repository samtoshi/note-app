// Evernote のエクスポート（.enex）を読みこむ。ブラウザの DOMParser でも Node でも動くように、小さな XML 読み取りを自前で持つ。

const NAMED = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: '\u00a0' };

export function decodeEntities(s) {
  return String(s || '').replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e) => {
    if (e[0] === '#') {
      const cp = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      try { return Number.isFinite(cp) ? String.fromCodePoint(cp) : m; } catch { return m; }
    }
    const k = e.toLowerCase();
    return k in NAMED ? NAMED[k] : m;
  });
}

/** Evernote の日時（YYYYMMDDTHHMMSSZ, UTC）→ ミリ秒。読めなければ null */
export function parseEnexDate(s) {
  const m = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(?:\.\d+)?Z?$/.exec(String(s || '').trim());
  if (!m) {
    const t = Date.parse(String(s || ''));
    return Number.isFinite(t) ? t : null;
  }
  const [, y, mo, d, h, mi, se] = m.map(Number);
  return Date.UTC(y, mo - 1, d, h, mi, se);
}

// ---- とても小さな XML パーサー（要素・属性・テキスト・CDATA） ----
function parseXml(xml) {
  const root = { name: '#root', attrs: {}, children: [] };
  const stack = [root];
  const s = String(xml || '');
  let i = 0;
  const top = () => stack[stack.length - 1];
  while (i < s.length) {
    const lt = s.indexOf('<', i);
    if (lt < 0) { top().children.push({ text: decodeEntities(s.slice(i)) }); break; }
    if (lt > i) top().children.push({ text: decodeEntities(s.slice(i, lt)) });
    if (s.startsWith('<![CDATA[', lt)) {
      const end = s.indexOf(']]>', lt + 9);
      top().children.push({ text: s.slice(lt + 9, end < 0 ? s.length : end), cdata: true });
      i = end < 0 ? s.length : end + 3;
      continue;
    }
    if (s.startsWith('<!--', lt)) { const end = s.indexOf('-->', lt + 4); i = end < 0 ? s.length : end + 3; continue; }
    if (s.startsWith('<?', lt) || s.startsWith('<!', lt)) { const end = s.indexOf('>', lt + 2); i = end < 0 ? s.length : end + 1; continue; }
    const gt = findTagEnd(s, lt);
    if (gt < 0) break;
    const inner = s.slice(lt + 1, gt).trim();
    if (inner.startsWith('/')) {
      const name = inner.slice(1).trim().toLowerCase();
      for (let k = stack.length - 1; k > 0; k--) { if (stack[k].name === name) { stack.length = k; break; } }
    } else {
      const selfClosing = inner.endsWith('/');
      const body = selfClosing ? inner.slice(0, -1) : inner;
      const nm = /^([^\s/>]+)/.exec(body);
      const name = (nm ? nm[1] : '').toLowerCase();
      const attrs = {};
      const attrRe = /([^\s=/>]+)\s*=\s*("([^"]*)"|'([^']*)')/g;
      let a;
      while ((a = attrRe.exec(body))) attrs[a[1].toLowerCase()] = decodeEntities(a[3] ?? a[4] ?? '');
      const el = { name, attrs, children: [] };
      top().children.push(el);
      if (!selfClosing) stack.push(el);
    }
    i = gt + 1;
  }
  return root;
}

function findTagEnd(s, start) {
  let q = null;
  for (let i = start + 1; i < s.length; i++) {
    const c = s[i];
    if (q) { if (c === q) q = null; }
    else if (c === '"' || c === "'") q = c;
    else if (c === '>') return i;
  }
  return -1;
}

function childrenNamed(el, name) { return (el?.children || []).filter((c) => c.name === name); }
function firstNamed(el, name) { return childrenNamed(el, name)[0] || null; }
function textOf(el) {
  if (!el) return '';
  return (el.children || []).map((c) => (c.name ? textOf(c) : c.text || '')).join('');
}
function findAll(el, name, out = []) {
  for (const c of el?.children || []) if (c.name) { if (c.name === name) out.push(c); findAll(c, name, out); }
  return out;
}

// ---- ENML → 読みやすいテキスト ----
const BLOCK = new Set(['div', 'p', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'blockquote', 'pre', 'table', 'section', 'article', 'header', 'footer']);

function enmlToText(node, ctx) {
  let out = '';
  for (const c of node.children || []) {
    if (!c.name) { out += c.text.replace(/\r/g, '').replace(/\n/g, ' '); continue; }
    const n = c.name;
    if (n === 'br') { out += '\n'; continue; }
    if (n === 'en-todo') {
      const checked = String(c.attrs.checked || '').toLowerCase() === 'true';
      out += (out && !out.endsWith('\n') ? '\n' : '') + (checked ? '[x] ' : '[ ] ');
      continue;
    }
    if (n === 'en-media') {
      const hash = String(c.attrs.hash || '').toLowerCase();
      if (hash) ctx.mediaHashes.push(hash);
      out += (out && !out.endsWith('\n') ? '\n' : '') + '\uFFFC' + '\n';
      continue;
    }
    if (n === 'hr') { out += (out && !out.endsWith('\n') ? '\n' : '') + '---\n'; continue; }
    if (n === 'ul' || n === 'ol') {
      const items = childrenNamed(c, 'li');
      let list = '';
      items.forEach((li, idx) => {
        const t = enmlToText(li, ctx).trim();
        const lines = t.split('\n');
        const bullet = n === 'ol' ? (idx + 1) + '. ' : '• ';
        list += bullet + lines[0] + '\n' + lines.slice(1).map((x) => '  ' + x).join('\n') + (lines.length > 1 ? '\n' : '');
      });
      if (!items.length) list = enmlToText(c, ctx);
      out += (out && !out.endsWith('\n') ? '\n' : '') + list;
      continue;
    }
    if (n === 'tr') {
      const cells = (c.children || []).filter((x) => x.name === 'td' || x.name === 'th').map((x) => enmlToText(x, ctx).trim().replace(/\n+/g, ' '));
      out += (out && !out.endsWith('\n') ? '\n' : '') + cells.join('\t') + '\n';
      continue;
    }
    if (n === 'a') {
      const href = c.attrs.href || '';
      const t = enmlToText(c, ctx);
      out += t;
      if (/^https?:\/\//i.test(href) && !t.includes(href)) out += (t.trim() ? ' ' : '') + href;
      continue;
    }
    if (n === 'style' || n === 'script') continue;
    const inner = enmlToText(c, ctx);
    if (BLOCK.has(n)) {
      out += (out && !out.endsWith('\n') ? '\n' : '') + inner + (inner.endsWith('\n') ? '' : '\n');
    } else out += inner;
  }
  return out;
}

function tidyText(t) {
  return String(t || '')
    .replace(/\u00a0/g, ' ')
    .split('\n').map((l) => l.replace(/[ \t]+$/g, ''))
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function base64ToBytes(b64) {
  const clean = String(b64 || '').replace(/[^A-Za-z0-9+/=]/g, '');
  if (!clean) return new Uint8Array(0);
  if (typeof atob === 'function') {
    const bin = atob(clean);
    const u8 = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i);
    return u8;
  }
  return new Uint8Array(Buffer.from(clean, 'base64'));
}

async function md5Hex(bytes) {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) return '';
  try {
    const buf = await subtle.digest('MD5', bytes);
    return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
  } catch { return ''; }
}

function num(v) {
  if (v == null || String(v).trim() === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

/**
 * .enex の中身を読みこむ。
 * 戻り値: { notes: [...], error?: string }
 * note: { title, body, tags, createdAt, updatedAt, url, lat, lng, images: [{ mime, name, bytes, hash }], skipped: [{ mime, name }] }
 * 本文中の添付の位置には \uFFFC が入る（呼び出し側で消すか置きかえる）。
 */
export async function parseEnex(xml) {
  const text = String(xml || '');
  if (!/<en-export[\s>]/i.test(text) && !/<note[\s>]/i.test(text)) {
    return { notes: [], error: 'Evernote のエクスポート（.enex）ではないようです' };
  }
  const root = parseXml(text);
  const noteEls = findAll(root, 'note');
  const notes = [];
  for (const el of noteEls) {
    const title = textOf(firstNamed(el, 'title')).trim();
    const contentRaw = textOf(firstNamed(el, 'content'));
    const ctx = { mediaHashes: [] };
    let body = '';
    if (contentRaw.trim()) {
      const doc = parseXml(contentRaw);
      const enNote = findAll(doc, 'en-note')[0] || doc;
      body = tidyText(enmlToText(enNote, ctx));
    }
    const createdAt = parseEnexDate(textOf(firstNamed(el, 'created')));
    const updatedAt = parseEnexDate(textOf(firstNamed(el, 'updated'))) || createdAt;
    const tags = [];
    for (const t of childrenNamed(el, 'tag')) { const v = textOf(t).trim(); if (v && !tags.includes(v)) tags.push(v); }
    const attrs = firstNamed(el, 'note-attributes');
    const url = attrs ? textOf(firstNamed(attrs, 'source-url')).trim() : '';
    const lat = attrs ? num(textOf(firstNamed(attrs, 'latitude'))) : null;
    const lng = attrs ? num(textOf(firstNamed(attrs, 'longitude'))) : null;
    const hasLoc = lat != null && lng != null && !(lat === 0 && lng === 0) && lat >= -90 && lat <= 90 && lng >= -180 && lng <= 180;
    const images = [];
    const skipped = [];
    for (const r of childrenNamed(el, 'resource')) {
      const mime = textOf(firstNamed(r, 'mime')).trim().toLowerCase();
      const dataEl = firstNamed(r, 'data');
      const ra = firstNamed(r, 'resource-attributes');
      const name = ra ? textOf(firstNamed(ra, 'file-name')).trim() : '';
      const bytes = base64ToBytes(textOf(dataEl));
      if (mime.startsWith('image/') && bytes.length) {
        const hash = await md5Hex(bytes);
        images.push({ mime, name, bytes, hash });
      } else skipped.push({ mime, name });
    }
    notes.push({
      title, body, tags, createdAt, updatedAt,
      url: /^https?:\/\//i.test(url) ? url : '',
      lat: hasLoc ? lat : null, lng: hasLoc ? lng : null,
      images, skipped, mediaHashes: ctx.mediaHashes,
    });
  }
  return { notes };
}

/** 本文から添付の位置マーク（\uFFFC）を取り除く */
export function stripMediaMarks(body) {
  return String(body || '').replace(/\uFFFC\n?/g, '').replace(/\n{3,}/g, '\n\n').trim();
}

/**
 * 読みこんだノートの種類を決める。
 * 位置情報があれば場所、URL があって本文が短い（URL とタイトル程度）ならブックマーク、それ以外はメモ。
 */
export function enexNoteType(n) {
  if (n.lat != null && n.lng != null) return 'place';
  if (n.url) {
    const rest = stripMediaMarks(n.body).replace(n.url, '').trim();
    if (rest.length <= 200) return 'bookmark';
  }
  return 'memo';
}

// ---------------- カテゴリー分類 ----------------

/** .enex のファイル名からカテゴリー名を作る（「仕事.enex」→「仕事」）。Evernote はノートブックごとに1ファイルで書き出す */
export function categoryFromFilename(filename) {
  let s = String(filename || '').split(/[\\/]/).pop();
  try { s = decodeURIComponent(s); } catch { /* そのまま */ }
  s = s.replace(/\.enex$/i, '').replace(/\s+/g, ' ').trim();
  return s.slice(0, 40);
}

/**
 * 取りこみ時のカテゴリーを決める。
 * mode: 'filename'（ファイル名をカテゴリーにする・初期値）/ 'custom'（指定したカテゴリー）/ 'none'（未分類）
 */
export function resolveImportCategory(filename, { mode = 'filename', custom = '' } = {}) {
  if (mode === 'none') return '';
  if (mode === 'custom') return String(custom || '').replace(/\s+/g, ' ').trim().slice(0, 40);
  return categoryFromFilename(filename);
}

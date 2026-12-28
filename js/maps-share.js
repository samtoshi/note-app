// Google マップの「共有」から届いた内容を読み取る（v11）
// Android の Google マップは、場所の名前（と住所）と https://maps.app.goo.gl/... を text に入れ、url は空のことが多い。

const URL_RE = /https?:\/\/[^\s<>"'）」』\]]+/gi;

const MAPS_HOSTS_ANY_PATH = new Set(['maps.app.goo.gl', 'maps.google.com', 'maps.google.co.jp']);
const GOOGLE_HOSTS_MAPS_PATH = new Set(['google.com', 'www.google.com', 'google.co.jp', 'www.google.co.jp']);

function toUrl(s) {
  try { return new URL(String(s || '').trim()); } catch { return null; }
}

/** Google マップの URL かどうか */
export function isGoogleMapsUrl(url) {
  const u = toUrl(url);
  if (!u || !/^https?:$/.test(u.protocol)) return false;
  const host = u.hostname.toLowerCase();
  const path = u.pathname || '/';
  if (MAPS_HOSTS_ANY_PATH.has(host)) return true;
  if (host === 'goo.gl') return path === '/maps' || path.startsWith('/maps/');
  if (GOOGLE_HOSTS_MAPS_PATH.has(host)) return path === '/maps' || path.startsWith('/maps/');
  return false;
}

function cleanUrl(s) {
  return String(s || '').replace(/[.,、。;:]+$/, '');
}

/** url → text → title の順に Google マップの URL を探す */
export function findGoogleMapsUrl({ title = '', text = '', url = '' } = {}) {
  const direct = cleanUrl(url);
  if (direct && isGoogleMapsUrl(direct)) return direct;
  for (const t of [text, title, url]) {
    const ms = String(t || '').match(URL_RE) || [];
    for (const m of ms) {
      const c = cleanUrl(m);
      if (isGoogleMapsUrl(c)) return c;
    }
  }
  return '';
}

function validCoord(lat, lng) {
  return Number.isFinite(lat) && Number.isFinite(lng) && lat >= -90 && lat <= 90 && lng >= -180 && lng <= 180;
}

function pair(lat, lng) {
  const a = Number(lat), b = Number(lng);
  return validCoord(a, b) ? { lat: a, lng: b } : null;
}

const NUM = '(-?\\d{1,3}(?:\\.\\d+)?)';

/**
 * URL に直接入っている座標を取り出す。
 * 優先順：!3d<lat>!4d<lng>（ピンの正確な位置）→ q / query / ll / center / destination の「緯度,経度」→ @<lat>,<lng>（表示の中心）
 */
export function extractCoordsFromMapsUrl(mapsUrl) {
  let s = String(mapsUrl || '');
  try { s = decodeURIComponent(s); } catch { /* そのまま使う */ }
  const exact = s.match(new RegExp('!3d' + NUM + '!4d' + NUM));
  if (exact) { const p = pair(exact[1], exact[2]); if (p) return { ...p, source: 'pin' }; }

  const u = toUrl(mapsUrl);
  if (u) {
    for (const key of ['q', 'query', 'll', 'center', 'destination', 'daddr']) {
      const v = u.searchParams.get(key);
      if (!v) continue;
      const m = String(v).replace(/^loc:/i, '').trim().match(new RegExp('^' + NUM + '\\s*,\\s*' + NUM + '$'));
      if (m) { const p = pair(m[1], m[2]); if (p) return { ...p, source: key }; }
    }
    // /maps/search/35.6,139.6 や /maps/place/35.6,139.6 のようなパス
    const pm = decodeURIComponentSafe(u.pathname).match(new RegExp('/maps/(?:search|place|dir)/' + NUM + ',\\s*\\+?' + NUM));
    if (pm) { const p = pair(pm[1], pm[2]); if (p) return { ...p, source: 'path' }; }
  }
  const at = s.match(new RegExp('@' + NUM + ',' + NUM));
  if (at) { const p = pair(at[1], at[2]); if (p) return { ...p, source: 'viewport' }; }
  return null;
}

function decodeURIComponentSafe(s) {
  try { return decodeURIComponent(s); } catch { return String(s || ''); }
}

/** /maps/place/<名前>/ から場所の名前を取り出す */
export function placeNameFromMapsUrl(mapsUrl) {
  const u = toUrl(mapsUrl);
  if (!u) return '';
  const m = u.pathname.match(/\/maps\/place\/([^/@]+)/);
  if (!m) return '';
  let name = decodeURIComponentSafe(m[1].replace(/\+/g, ' ')).replace(/\+/g, ' ').trim();
  if (!name || new RegExp('^' + NUM + '\\s*,\\s*' + NUM + '$').test(name)) return '';
  return name;
}

/** URL の q / query が場所の名前（座標ではない）なら取り出す */
function queryTextFromMapsUrl(mapsUrl) {
  const u = toUrl(mapsUrl);
  if (!u) return '';
  for (const key of ['q', 'query']) {
    const v = String(u.searchParams.get(key) || '').trim();
    if (v && !/^loc:/i.test(v) && !new RegExp('^' + NUM + '\\s*,\\s*' + NUM + '$').test(v) && !/^https?:/i.test(v)) return v;
  }
  return '';
}

const BOILERPLATE = [
  /(?:Check out|View|See)\s+(.+?)\s+on\s+Google\s+Maps\.?/gi,
  /\s+on\s+Google\s+Maps\.?/gi,
  /Shared\s+(?:via|from|with)\s+Google\s+Maps/gi,
  /Google\s*マップで(?:共有|見る|開く|表示)?/gi,
  /^Google\s*Maps$/gi,
  /^Google\s*マップ$/gi,
  /の地図/g,
];

function stripBoilerplate(line) {
  let s = String(line || '').replace(URL_RE, ' ');
  BOILERPLATE.forEach((re, i) => { s = s.replace(re, i === 0 ? '$1' : ' '); });
  return s.replace(/^[\s:：\-–—]+|[\s:：\-–—]+$/g, '').replace(/[ \t]{2,}/g, ' ').trim();
}

function linesOf(...texts) {
  const out = [];
  for (const t of texts) {
    for (const raw of String(t || '').split(/\r?\n/)) {
      const s = stripBoilerplate(raw);
      if (s && !out.includes(s)) out.push(s);
    }
  }
  return out;
}

function looksLikeAddress(line) {
  const s = String(line || '');
  return /^〒?\s*\d{3}-?\d{4}/.test(s) || /[都道府県].*[市区町村郡]/.test(s) || /\d+(?:-\d+)+/.test(s) && /[都道府県市区町村]/.test(s);
}

/**
 * 共有された内容が Google マップの場所なら { isMapsShare, mapsUrl, name, address, searchQuery, lat, lng } を返す。
 * Google マップの URL がなければ null（ふつうの Web ページの共有はこれまでどおりブックマークになる）。
 */
export function parseGoogleMapsShare(payload = {}) {
  const title = String(payload?.title || '');
  const text = String(payload?.text || '');
  const url = String(payload?.url || '');
  const mapsUrl = findGoogleMapsUrl({ title, text, url });
  if (!mapsUrl) return null;

  const titleLines = linesOf(title);
  const textLines = linesOf(text);
  let name = '';
  let address = '';

  if (titleLines.length) {
    name = titleLines[0];
    const rest = [...titleLines.slice(1), ...textLines].filter((l) => l !== name);
    address = rest.join(' ');
  } else if (textLines.length) {
    if (textLines.length === 1 && looksLikeAddress(textLines[0])) {
      address = textLines[0];
    } else {
      name = textLines[0];
      address = textLines.slice(1).join(' ');
    }
  }
  if (!name) name = placeNameFromMapsUrl(mapsUrl);
  if (!name && !address) {
    const q = queryTextFromMapsUrl(mapsUrl);
    if (q) name = q;
  }
  // 名前が住所そのものなら、住所としても使う
  if (name && !address && looksLikeAddress(name) && /^〒/.test(name)) { address = name; }

  const coords = extractCoordsFromMapsUrl(mapsUrl);
  const searchQuery = [name, address].filter(Boolean).join(' ').trim();
  return {
    isMapsShare: true,
    mapsUrl,
    name,
    address,
    searchQuery,
    lat: coords ? coords.lat : null,
    lng: coords ? coords.lng : null,
  };
}

/**
 * 共有された場所の座標を決める。
 * URL に座標があればそれを使い、なければ searchQuery（名前＋住所）で search(query) を呼んで先頭の候補を使う。
 * search は共通の形 [{ name, address, lat, lng, genre }] を返す Promise。失敗しても例外にせず、名前と mapsUrl を残す。
 */
export async function resolveMapsSharePlace(parsed, search) {
  const out = {
    name: parsed?.name || '',
    address: parsed?.address || '',
    mapsUrl: parsed?.mapsUrl || '',
    lat: null,
    lng: null,
    genre: 'other',
    resolvedBy: '',
    candidates: [],
  };
  if (!parsed) return out;
  if (validCoord(parsed.lat, parsed.lng) && parsed.lat != null && parsed.lng != null) {
    out.lat = parsed.lat;
    out.lng = parsed.lng;
    out.resolvedBy = 'url';
    return out;
  }
  const q = String(parsed.searchQuery || [parsed.name, parsed.address].filter(Boolean).join(' ')).trim();
  if (!q || typeof search !== 'function') return out;
  let items = [];
  try { items = (await search(q)) || []; } catch { items = []; }
  const good = items.filter((p) => p && validCoord(Number(p.lat), Number(p.lng)) && p.lat != null && p.lng != null);
  out.candidates = good;
  if (!good.length) return out;
  const top = pickShareCandidate(parsed, good);
  if (!top) {
    // 候補はあるが、共有された名前・住所と合うものがない：勝手に別の場所へピンを置かず、ユーザーに選んでもらう
    out.resolvedBy = 'ambiguous';
    return out;
  }
  out.lat = Number(top.lat);
  out.lng = Number(top.lng);
  out.resolvedBy = 'search';
  if (!out.address && top.address) out.address = String(top.address);
  if (!out.name && top.name) out.name = String(top.name);
  if (top.genre) out.genre = top.genre;
  return out;
}

const norm = (s) => String(s || '').normalize('NFKC').toLowerCase().replace(/[\s\u3000・,、。\-−ー]/g, '');

/** 住所から町名（例：「尾山台」「奥沢」）を取り出す */
export function localityTokens(address) {
  const s = String(address || '').normalize('NFKC');
  const out = new Set();
  const re = /(?:都|道|府|県|市|区|町|村|郡)([^\d\s〒,、]{2,8}?)(?=\d|丁目|$|[\s,、])/g;
  let m;
  while ((m = re.exec(s))) {
    out.add(m[1]);
    re.lastIndex = m.index + m[0].length - m[1].length;
  }
  return [...out];
}

/**
 * 検索候補から、共有された場所らしいものを選ぶ。合わなければ null。
 * - 共有された住所に町名があれば、その町名を住所に含む候補だけを見る（なければ null）
 * - 共有された名前があれば、名前が一致・含む候補、なければブランド名（最初の語）が一致する候補
 * - 手がかりがなく候補が 1 件だけならそれ
 */
export function pickShareCandidate(parsed, candidates) {
  const list = candidates || [];
  if (!list.length) return null;
  const name = norm(parsed?.name);
  const localities = localityTokens(parsed?.address).map(norm).filter(Boolean);
  let pool = list;
  if (localities.length) {
    const inArea = list.filter((c) => { const a = norm(c.address) + norm(c.name); return localities.some((t) => a.includes(t)); });
    if (!inArea.length) return null;
    pool = inArea;
  }
  if (name) {
    const exact = pool.find((c) => norm(c.name) === name);
    if (exact) return exact;
    const partial = pool.find((c) => { const n = norm(c.name); return n && (n.includes(name) || name.includes(n)); });
    if (partial) return partial;
    const brand = norm(String(parsed?.name || '').split(/[\s\u3000]+/)[0]);
    if (brand.length >= 2) {
      const b = pool.find((c) => norm(c.name).includes(brand));
      if (b) return b;
    }
    return null;
  }
  if (localities.length || list.length === 1) return pool[0];
  return null;
}

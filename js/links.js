// 外部リンクの開き方。Android では Firefox で開く intent URL に書きかえる（設定で OFF にできる）。

export const FIREFOX_PACKAGE = 'org.mozilla.firefox';

export function isAndroid(ua = globalThis.navigator?.userAgent || '') {
  return /Android/i.test(String(ua || ''));
}

/** http / https の URL だけを対象にする */
export function isHttpUrl(url) {
  const s = String(url || '').trim();
  if (!/^https?:\/\//i.test(s)) return false;
  try { const u = new URL(s); return (u.protocol === 'http:' || u.protocol === 'https:') && !!u.host; } catch { return false; }
}

/**
 * Android の Firefox で開く intent URL をつくる。
 * 元の URL の #フラグメント は %23 にして、intent の区切り「#Intent;」とぶつからないようにする。
 * Firefox が入っていないときは S.browser_fallback_url（元の URL）が開く。
 */
export function firefoxIntentUrl(url) {
  const original = String(url || '').trim();
  const m = /^(https?):\/\/(.*)$/i.exec(original);
  if (!m) return original;
  const scheme = m[1].toLowerCase();
  // intent のパラメータは「;」区切りなので、パスに含まれる「;」も逃がす
  const rest = m[2].replace(/#/g, '%23').replace(/;/g, '%3B');
  return 'intent://' + rest + '#Intent;scheme=' + scheme + ';package=' + FIREFOX_PACKAGE
    + ';S.browser_fallback_url=' + encodeURIComponent(original) + ';end';
}

/** Firefox で開く条件：Android で、設定「AndroidでリンクをFirefoxで開く」が ON（初期値 ON） */
export function useFirefox(opts = {}) {
  const ua = opts.ua ?? globalThis.navigator?.userAgent ?? '';
  const enabled = opts.openLinksInFirefox !== false;
  return enabled && isAndroid(ua);
}

/**
 * 外部リンクの href と属性。
 * Google マップのナビなど、アプリで開きたいリンクは firefox: false を渡す。
 */
export function externalLink(url, opts = {}) {
  const original = String(url || '').trim();
  const firefox = opts.firefox !== false && isHttpUrl(original) && useFirefox(opts);
  if (firefox) return { href: firefoxIntentUrl(original), target: '', rel: 'noopener noreferrer', firefox: true };
  return { href: original, target: '_blank', rel: 'noopener noreferrer', firefox: false };
}

const escAttr = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

/** <a ...> の属性部分（href / target / rel） */
export function externalLinkAttrs(url, opts = {}) {
  const l = externalLink(url, opts);
  return 'href="' + escAttr(l.href) + '"' + (l.target ? ' target="' + l.target + '"' : '') + ' rel="' + l.rel + '"' + (l.firefox ? ' data-firefox="1"' : '');
}

const URL_RE = /https?:\/\/[^\s<>"'\u3000\u3001\u3002\u300c\u300d\u300e\u300f\uff08\uff09\u3010\u3011]+/gi;

/** 文章の中の http(s) URL を重複なしで取り出す（末尾の句読点や閉じかっこは外す） */
export function extractUrls(text) {
  const out = [];
  for (const m of String(text || '').matchAll(URL_RE)) {
    let u = m[0].replace(/[)\].,!?:]+$/, '');
    // 対応する開きかっこがない閉じかっこは外す
    while (/[)）]$/.test(u) && (u.match(/[(（]/g) || []).length < (u.match(/[)）]/g) || []).length) u = u.slice(0, -1);
    if (isHttpUrl(u) && !out.includes(u)) out.push(u);
  }
  return out;
}

// Firebase と Google ドライブの設定
// - 正式稼働用の Firebase プロジェクト note-app-957fb と Google ドライブのクライアント ID を組み込み済み
//   → どの端末でも https://samtoshi.github.io/note-app/ を開いてすぐ Google ログイン・同期できます
// - 設定のしかたは docs/SETUP.md を見てください
// - 設定画面から貼りつけた値は、この端末の中（localStorage）にだけ保存され、こちらの値より優先されます
// ※ Firebase の Web 設定値は公開されても大丈夫な設計です（守りはセキュリティルールで行います）

export const firebaseConfig = {
  apiKey: 'AIzaSyAAqZFgBYezi6iHoEUTHZ2RxMbxxcfxfkU',
  authDomain: 'note-app-957fb.firebaseapp.com',
  projectId: 'note-app-957fb',
  storageBucket: 'note-app-957fb.firebasestorage.app',
  // Firebase Storage は無料プラン（Spark）では使えないため標準では使わない。プライベートの添付も Firestore に保存する
  // （Storage を有効にしたプロジェクトで使いたいときだけ enableStorage: true にする）
  enableStorage: false,
  messagingSenderId: '550747588301',
  appId: '1:550747588301:web:ac8939592fc0eda5958b84',
};

// Google ドライブ連携（Google Identity Services）の OAuth クライアント ID
export const googleDriveClientId = '550747588301-def2bshbu0vm57gdrlf5k3fjij41f62v.apps.googleusercontent.com';

export const LS_FIREBASE = 'note-app:firebase-config';
export const LS_DRIVE = 'note-app:gdrive-client-id';

function ls() { try { return globalThis.localStorage || null; } catch { return null; } }

/** 設定画面に貼りつけた文字列（JSON か、Firebase の「const firebaseConfig = {...}」）から設定を読む */
export function parseFirebaseConfigText(text) {
  const s = String(text || '').trim();
  if (!s) return null;
  const start = s.indexOf('{');
  const end = s.lastIndexOf('}');
  if (start < 0 || end < start) throw new Error('設定の { … } が見つかりません');
  let body = s.slice(start, end + 1);
  let obj;
  try { obj = JSON.parse(body); }
  catch {
    // キーに引用符がない JS 形式にも対応
    body = body.replace(/([\{,]\s*)([A-Za-z_][A-Za-z0-9_]*)\s*:/g, '$1"$2":').replace(/'/g, '"').replace(/,\s*}/g, '}');
    try { obj = JSON.parse(body); } catch { throw new Error('設定を読み取れませんでした。Firebase の firebaseConfig をそのまま貼りつけてください'); }
  }
  if (!obj || typeof obj !== 'object') throw new Error('設定の形式が正しくありません');
  return obj;
}

export function isFirebaseConfigured(cfg) {
  return !!(cfg && cfg.apiKey && cfg.projectId && cfg.appId
    && !String(cfg.apiKey).startsWith('YOUR') && !String(cfg.projectId).startsWith('YOUR') && !String(cfg.appId).startsWith('YOUR'));
}

export function isDriveConfigured(id) {
  return !!(id && !String(id).startsWith('YOUR') && /\.apps\.googleusercontent\.com$/.test(String(id).trim()));
}

export function getFirebaseConfig() {
  try {
    const raw = ls()?.getItem(LS_FIREBASE);
    if (raw) { const c = JSON.parse(raw); if (isFirebaseConfigured(c)) return c; }
  } catch {}
  return firebaseConfig;
}

export function setFirebaseConfig(cfg) {
  if (cfg) ls()?.setItem(LS_FIREBASE, JSON.stringify(cfg)); else ls()?.removeItem(LS_FIREBASE);
}

export function getDriveClientId() {
  try { const v = ls()?.getItem(LS_DRIVE); if (isDriveConfigured(v)) return v.trim(); } catch {}
  return googleDriveClientId;
}

export function setDriveClientId(id) {
  if (id) ls()?.setItem(LS_DRIVE, String(id).trim()); else ls()?.removeItem(LS_DRIVE);
}

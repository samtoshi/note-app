// Google ドライブ連携（Google Identity Services のトークン方式 ＋ Drive API v3）
// - 使う権限は drive.file だけ（このアプリが作ったファイルと、アプリ専用フォルダだけにさわれる）
// - 通常（Googleドライブ）のノートを、マイドライブ / AppData / note-app に JSON と画像で保存する
//   （「AppData」はほかのアプリでも使える共通の親フォルダ）
import { getDriveClientId, isDriveConfigured } from './firebase-config.js';

const GIS_SRC = 'https://accounts.google.com/gsi/client';
const SCOPE = 'https://www.googleapis.com/auth/drive.file';
const API = 'https://www.googleapis.com/drive/v3';
const UPLOAD = 'https://www.googleapis.com/upload/drive/v3';
/** 以前の保存先（マイドライブ直下）。ここにあるファイルは新しいフォルダへ移す */
export const LEGACY_FOLDER_NAME = 'ノートアプリ (note-app)';
/** v4 までの親フォルダ名。この中の note-app にあるファイルも新しい保存先へ移す */
export const PREVIOUS_PARENT_FOLDER_NAME = 'アプリDATA';
export const DEFAULT_PARENT_FOLDER_NAME = 'AppData';
export const DEFAULT_APP_FOLDER_NAME = 'note-app';
const PARENT_NAME_KEY = 'note-app-drive-parent-folder';
const APP_NAME_KEY = 'note-app-drive-app-folder';
const FOLDER_MIME = 'application/vnd.google-apps.folder';

function cleanFolderName(v, fallback) {
  const s = String(v ?? '').replace(/[\\/]/g, '').trim();
  return s || fallback;
}

/** 設定されたフォルダ名（localStorage）。初期値は AppData / note-app */
export function getDriveFolderNames(storage = globalThis.localStorage) {
  let p = '', a = '';
  try { p = storage?.getItem(PARENT_NAME_KEY) || ''; a = storage?.getItem(APP_NAME_KEY) || ''; } catch { /* ignore */ }
  return { parentFolderName: cleanFolderName(p, DEFAULT_PARENT_FOLDER_NAME), appFolderName: cleanFolderName(a, DEFAULT_APP_FOLDER_NAME) };
}

export function setDriveFolderNames({ parentFolderName, appFolderName } = {}, storage = globalThis.localStorage) {
  try {
    const p = cleanFolderName(parentFolderName, DEFAULT_PARENT_FOLDER_NAME);
    const a = cleanFolderName(appFolderName, DEFAULT_APP_FOLDER_NAME);
    if (p === DEFAULT_PARENT_FOLDER_NAME) storage?.removeItem(PARENT_NAME_KEY); else storage?.setItem(PARENT_NAME_KEY, p);
    if (a === DEFAULT_APP_FOLDER_NAME) storage?.removeItem(APP_NAME_KEY); else storage?.setItem(APP_NAME_KEY, a);
  } catch { /* ignore */ }
  return getDriveFolderNames(storage);
}

export function driveFolderPath(names = getDriveFolderNames()) {
  return 'マイドライブ / ' + names.parentFolderName + ' / ' + names.appFolderName;
}

const escQ = (s) => String(s).replace(/\\/g, '\\\\').replace(/'/g, "\\'");
const TOKEN_KEY = 'note-app:gdrive-token';

export function driveConfigured() {
  try { return isDriveConfigured(getDriveClientId()); } catch { return false; }
}

let gisPromise = null;
function loadGis() {
  if (gisPromise) return gisPromise;
  gisPromise = new Promise((resolve, reject) => {
    if (globalThis.google?.accounts?.oauth2) { resolve(globalThis.google); return; }
    const s = document.createElement('script');
    s.src = GIS_SRC; s.async = true;
    s.onload = () => resolve(globalThis.google);
    s.onerror = () => { gisPromise = null; reject(new Error('Google のログイン部品を読みこめませんでした（オフライン？）')); };
    document.head.appendChild(s);
  });
  return gisPromise;
}

export class GoogleDrive {
  constructor() {
    this.token = null;
    this.expiresAt = 0;
    this.folderId = null;
    this.parentFolderId = null;
    this.migrated = false;
    try {
      const t = JSON.parse(sessionStorage.getItem(TOKEN_KEY) || 'null');
      if (t && t.expiresAt > Date.now() + 60000) { this.token = t.token; this.expiresAt = t.expiresAt; }
    } catch {}
  }

  get connected() { return !!this.token && this.expiresAt > Date.now() + 30000; }

  /** ユーザーの操作（ボタン）から呼ぶ。アクセストークンをもらう */
  async connect() {
    if (!driveConfigured()) throw new Error('Google ドライブのクライアント ID が設定されていません');
    const g = await loadGis();
    return new Promise((resolve, reject) => {
      const client = g.accounts.oauth2.initTokenClient({
        client_id: getDriveClientId(),
        scope: SCOPE,
        callback: (resp) => {
          if (resp.error) { reject(new Error(resp.error_description || resp.error)); return; }
          this.token = resp.access_token;
          this.expiresAt = Date.now() + (Number(resp.expires_in || 3600) - 60) * 1000;
          try { sessionStorage.setItem(TOKEN_KEY, JSON.stringify({ token: this.token, expiresAt: this.expiresAt })); } catch {}
          resolve(true);
        },
        error_callback: (err) => reject(new Error(err?.message || err?.type || 'Google ドライブの許可がキャンセルされました')),
      });
      client.requestAccessToken({ prompt: '' });
    });
  }

  disconnect() {
    const t = this.token;
    this.token = null; this.expiresAt = 0; this.folderId = null; this.parentFolderId = null; this.migrated = false;
    try { sessionStorage.removeItem(TOKEN_KEY); } catch {}
    try { if (t) globalThis.google?.accounts?.oauth2?.revoke(t, () => {}); } catch {}
  }

  async api(url, opts = {}) {
    if (!this.connected) { const e = new Error('Google ドライブに接続していません'); e.code = 'drive-not-connected'; throw e; }
    const res = await fetch(url, { ...opts, headers: { ...(opts.headers || {}), Authorization: 'Bearer ' + this.token } });
    if (res.status === 401) { this.token = null; const e = new Error('Google ドライブの接続が切れました。もう一度接続してください'); e.code = 'drive-not-connected'; throw e; }
    if (!res.ok) { const txt = await res.text().catch(() => ''); throw new Error('Google ドライブのエラー ' + res.status + ' ' + txt.slice(0, 200)); }
    return res;
  }

  /** フォルダ名の設定を変えたとき、覚えているフォルダ ID を捨てる */
  resetFolders() { this.folderId = null; this.parentFolderId = null; this.migrated = false; }

  async findFolder(name, parentId) {
    const q = "mimeType='" + FOLDER_MIME + "' and name='" + escQ(name) + "' and '" + escQ(parentId) + "' in parents and trashed=false";
    const res = await this.api(API + '/files?' + new URLSearchParams({ q, spaces: 'drive', fields: 'files(id,name)', pageSize: '10' }));
    const json = await res.json();
    return json.files?.[0]?.id || null;
  }

  async createFolder(name, parentId) {
    const created = await this.api(API + '/files?fields=id', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name, mimeType: FOLDER_MIME, parents: [parentId] }),
    });
    return (await created.json()).id;
  }

  async findOrCreateFolder(name, parentId) {
    return (await this.findFolder(name, parentId)) || (await this.createFolder(name, parentId));
  }

  /**
   * マイドライブ / parentFolderName（AppData）/ appFolderName（note-app）を用意して、アプリ用フォルダの ID を返す。
   * 以前の保存先「ノートアプリ (note-app)」がマイドライブ直下にあれば、その中のファイルを新しいフォルダへ移す。
   */
  async ensureFolder() {
    if (this.folderId) return this.folderId;
    const { parentFolderName, appFolderName } = getDriveFolderNames();
    this.parentFolderId = await this.findOrCreateFolder(parentFolderName, 'root');
    this.folderId = await this.findOrCreateFolder(appFolderName, this.parentFolderId);
    if (!this.migrated) {
      this.migrated = true;
      try { await this.migrateLegacyFolder(); } catch (e) { console.warn('以前のフォルダからの移動をスキップしました', e); }
      try { await this.migratePreviousParent(); } catch (e) { console.warn('前の親フォルダからの移動をスキップしました', e); }
    }
    return this.folderId;
  }

  async migrateLegacyFolder() {
    const legacy = await this.findFolder(LEGACY_FOLDER_NAME, 'root');
    if (!legacy || legacy === this.folderId || legacy === this.parentFolderId) return 0;
    let moved = 0;
    let pageToken = '';
    do {
      const p = new URLSearchParams({ q: "'" + legacy + "' in parents and trashed=false", fields: 'nextPageToken,files(id,name)', pageSize: '1000', spaces: 'drive' });
      if (pageToken) p.set('pageToken', pageToken);
      const json = await (await this.api(API + '/files?' + p)).json();
      for (const f of json.files || []) {
        await this.api(API + '/files/' + f.id + '?' + new URLSearchParams({ addParents: this.folderId, removeParents: legacy, fields: 'id,parents' }), { method: 'PATCH' });
        moved++;
      }
      pageToken = json.nextPageToken || '';
    } while (pageToken);
    return moved;
  }

  /** 以前の「アプリDATA / note-app」にあるファイルを、今の保存先へ移す */
  async migratePreviousParent() {
    const { parentFolderName, appFolderName } = getDriveFolderNames();
    if (parentFolderName === PREVIOUS_PARENT_FOLDER_NAME) return 0;
    const prevParent = await this.findFolder(PREVIOUS_PARENT_FOLDER_NAME, 'root');
    if (!prevParent || prevParent === this.parentFolderId) return 0;
    const prevApp = await this.findFolder(appFolderName, prevParent);
    if (!prevApp || prevApp === this.folderId) return 0;
    return this.moveChildren(prevApp, this.folderId);
  }

  async moveChildren(fromId, toId) {
    let moved = 0;
    let pageToken = '';
    do {
      const p = new URLSearchParams({ q: "'" + fromId + "' in parents and trashed=false", fields: 'nextPageToken,files(id,name)', pageSize: '1000', spaces: 'drive' });
      if (pageToken) p.set('pageToken', pageToken);
      const json = await (await this.api(API + '/files?' + p)).json();
      for (const f of json.files || []) {
        await this.api(API + '/files/' + f.id + '?' + new URLSearchParams({ addParents: toId, removeParents: fromId, fields: 'id,parents' }), { method: 'PATCH' });
        moved++;
      }
      pageToken = json.nextPageToken || '';
    } while (pageToken);
    return moved;
  }

  /** アプリ専用フォルダのファイル一覧 */
  async listFiles() {
    const folder = await this.ensureFolder();
    const out = [];
    let pageToken = '';
    do {
      const p = new URLSearchParams({ q: "'" + folder + "' in parents and trashed=false", fields: 'nextPageToken,files(id,name,mimeType,modifiedTime,appProperties,size)', pageSize: '1000', spaces: 'drive' });
      if (pageToken) p.set('pageToken', pageToken);
      const json = await (await this.api(API + '/files?' + p)).json();
      out.push(...(json.files || []));
      pageToken = json.nextPageToken || '';
    } while (pageToken);
    return out;
  }

  async findByName(name) {
    const folder = await this.ensureFolder();
    const q = "'" + folder + "' in parents and name='" + name.replace(/'/g, "\\'") + "' and trashed=false";
    const json = await (await this.api(API + '/files?' + new URLSearchParams({ q, fields: 'files(id,name)', pageSize: '5' }))).json();
    return json.files?.[0]?.id || null;
  }

  /** 作成または上書き（multipart）。appProperties に noteId などを入れる */
  async upload(name, body, mimeType, appProperties = {}, existingId = null) {
    const folder = await this.ensureFolder();
    const id = existingId || (await this.findByName(name));
    const boundary = 'noteapp' + Math.random().toString(36).slice(2);
    const meta = id ? { name, appProperties } : { name, appProperties, parents: [folder] };
    const blob = body instanceof Blob ? body : new Blob([body], { type: mimeType });
    const multipart = new Blob([
      '--' + boundary + '\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n' + JSON.stringify(meta) + '\r\n',
      '--' + boundary + '\r\nContent-Type: ' + mimeType + '\r\n\r\n',
      blob,
      '\r\n--' + boundary + '--',
    ]);
    const url = UPLOAD + '/files' + (id ? '/' + id : '') + '?uploadType=multipart&fields=id,name,modifiedTime';
    const res = await this.api(url, { method: id ? 'PATCH' : 'POST', headers: { 'Content-Type': 'multipart/related; boundary=' + boundary }, body: multipart });
    return res.json();
  }

  async downloadJSON(id) { return (await this.api(API + '/files/' + id + '?alt=media')).json(); }
  async downloadBlob(id) { return (await this.api(API + '/files/' + id + '?alt=media')).blob(); }

  async deleteFile(id) {
    try { await this.api(API + '/files/' + id, { method: 'DELETE' }); }
    catch (e) { if (!/ 404 /.test(e.message)) throw e; }
  }
}

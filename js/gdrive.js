// Google ドライブ連携（Google Identity Services のトークン方式 ＋ Drive API v3）
// - 使う権限は drive.file だけ（このアプリが作ったファイルと、アプリ専用フォルダだけにさわれる）
// - 通常（Googleドライブ）のノートを、アプリ専用フォルダ「ノートアプリ (note-app)」に JSON と画像で保存する
import { getDriveClientId, isDriveConfigured } from './firebase-config.js';

const GIS_SRC = 'https://accounts.google.com/gsi/client';
const SCOPE = 'https://www.googleapis.com/auth/drive.file';
const API = 'https://www.googleapis.com/drive/v3';
const UPLOAD = 'https://www.googleapis.com/upload/drive/v3';
export const FOLDER_NAME = 'ノートアプリ (note-app)';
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
    this.token = null; this.expiresAt = 0; this.folderId = null;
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

  async ensureFolder() {
    if (this.folderId) return this.folderId;
    const q = "mimeType='application/vnd.google-apps.folder' and name='" + FOLDER_NAME.replace(/'/g, "\\'") + "' and trashed=false";
    const res = await this.api(API + '/files?' + new URLSearchParams({ q, spaces: 'drive', fields: 'files(id,name)', pageSize: '10' }));
    const json = await res.json();
    if (json.files?.length) { this.folderId = json.files[0].id; return this.folderId; }
    const created = await this.api(API + '/files?fields=id', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: FOLDER_NAME, mimeType: 'application/vnd.google-apps.folder' }),
    });
    this.folderId = (await created.json()).id;
    return this.folderId;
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

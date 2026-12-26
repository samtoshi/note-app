// 端末の中の保存（IndexedDB）。一覧・検索はいつもここから読むので、保存先がクラウドでもすぐ表示できる。
// stores:
//   notes       … ノート（復号ずみの内容。この端末の中だけ）
//   attachments … 添付画像（Blob）
//   kv          … 設定・鍵の情報・同期の状態
//   shares      … 共有ボタンから届いたデータ（sw.js と同じ DB を使う）

export const DB_NAME = 'note-app';
export const DB_VERSION = 1;

export function upgradeSchema(db) {
  if (!db.objectStoreNames.contains('notes')) db.createObjectStore('notes', { keyPath: 'id' });
  if (!db.objectStoreNames.contains('attachments')) {
    const s = db.createObjectStore('attachments', { keyPath: 'id' });
    s.createIndex('noteId', 'noteId', { unique: false });
  }
  if (!db.objectStoreNames.contains('kv')) db.createObjectStore('kv', { keyPath: 'key' });
  if (!db.objectStoreNames.contains('shares')) db.createObjectStore('shares', { keyPath: 'id', autoIncrement: true });
}

function req(r) {
  return new Promise((resolve, reject) => { r.onsuccess = () => resolve(r.result); r.onerror = () => reject(r.error); });
}

export class NoteDB {
  constructor(idb = globalThis.indexedDB) { this.idb = idb; this.dbp = null; }

  open() {
    if (!this.dbp) this.dbp = new Promise((resolve, reject) => {
      if (!this.idb) { reject(new Error('この環境では IndexedDB が使えません')); return; }
      const r = this.idb.open(DB_NAME, DB_VERSION);
      r.onupgradeneeded = () => upgradeSchema(r.result);
      r.onsuccess = () => resolve(r.result);
      r.onerror = () => reject(r.error);
    });
    return this.dbp;
  }

  async store(name, mode = 'readonly') {
    const db = await this.open();
    return db.transaction(name, mode).objectStore(name);
  }

  // ---- notes ----
  async getAllNotes() { return req((await this.store('notes')).getAll()); }
  async getNote(id) { return req((await this.store('notes')).get(id)); }
  async putNote(note) { await req((await this.store('notes', 'readwrite')).put(note)); return note; }
  async putNotes(notes) {
    const db = await this.open();
    await new Promise((resolve, reject) => {
      const tx = db.transaction('notes', 'readwrite');
      const s = tx.objectStore('notes');
      for (const n of notes) s.put(n);
      tx.oncomplete = resolve; tx.onerror = () => reject(tx.error);
    });
  }
  async deleteNoteHard(id) { await req((await this.store('notes', 'readwrite')).delete(id)); }

  // ---- attachments ----
  async getAttachment(id) { return req((await this.store('attachments')).get(id)); }
  async putAttachment(att) { await req((await this.store('attachments', 'readwrite')).put(att)); return att; }
  async deleteAttachment(id) { await req((await this.store('attachments', 'readwrite')).delete(id)); }
  async attachmentsForNote(noteId) { return req((await this.store('attachments')).index('noteId').getAll(noteId)); }
  async allAttachments() { return req((await this.store('attachments')).getAll()); }

  // ---- kv ----
  async kvGet(key, fallback = undefined) {
    const row = await req((await this.store('kv')).get(key));
    return row ? row.value : fallback;
  }
  async kvSet(key, value) { await req((await this.store('kv', 'readwrite')).put({ key, value })); return value; }
  async kvDel(key) { await req((await this.store('kv', 'readwrite')).delete(key)); }
  async kvAll() { return req((await this.store('kv')).getAll()); }

  // ---- shares ----
  async takeShares() {
    const db = await this.open();
    return new Promise((resolve, reject) => {
      const tx = db.transaction('shares', 'readwrite');
      const s = tx.objectStore('shares');
      const g = s.getAll();
      g.onsuccess = () => { s.clear(); };
      tx.oncomplete = () => resolve(g.result || []);
      tx.onerror = () => reject(tx.error);
    });
  }

  async clearAll() {
    const db = await this.open();
    await new Promise((resolve, reject) => {
      const tx = db.transaction(['notes', 'attachments', 'kv', 'shares'], 'readwrite');
      for (const n of ['notes', 'attachments', 'kv', 'shares']) tx.objectStore(n).clear();
      tx.oncomplete = resolve; tx.onerror = () => reject(tx.error);
    });
  }

  async usage() {
    try { return (await navigator.storage?.estimate?.()) || null; } catch { return null; }
  }
}

/** テスト用：メモリだけの保存（IndexedDB と同じ呼び出し方） */
export class MemoryDB {
  constructor() { this.notes = new Map(); this.atts = new Map(); this.kv = new Map(); this.shares = []; }
  async open() { return this; }
  async getAllNotes() { return [...this.notes.values()].map((n) => structuredClone(n)); }
  async getNote(id) { const n = this.notes.get(id); return n ? structuredClone(n) : undefined; }
  async putNote(note) { this.notes.set(note.id, structuredClone(note)); return note; }
  async putNotes(notes) { for (const n of notes) await this.putNote(n); }
  async deleteNoteHard(id) { this.notes.delete(id); }
  async getAttachment(id) { return this.atts.get(id); }
  async putAttachment(att) { this.atts.set(att.id, att); return att; }
  async deleteAttachment(id) { this.atts.delete(id); }
  async attachmentsForNote(noteId) { return [...this.atts.values()].filter((a) => a.noteId === noteId); }
  async allAttachments() { return [...this.atts.values()]; }
  async kvGet(key, fallback = undefined) { return this.kv.has(key) ? structuredClone(this.kv.get(key)) : fallback; }
  async kvSet(key, value) { this.kv.set(key, structuredClone(value)); return value; }
  async kvDel(key) { this.kv.delete(key); }
  async kvAll() { return [...this.kv.entries()].map(([key, value]) => ({ key, value })); }
  async takeShares() { const s = this.shares; this.shares = []; return s; }
  async clearAll() { this.notes.clear(); this.atts.clear(); this.kv.clear(); this.shares = []; }
}

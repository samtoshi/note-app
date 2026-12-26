// Firebase（Google ログイン ＋ Firestore の同期。プライベートの暗号化データも Firestore に置く）
// - Firebase Storage は標準では使わない（無料プランでは Storage が使えず storage/unknown になるため）
//   設定に enableStorage: true を書いたときだけ Storage を使い、エラーが出たら Firestore に切りかえる
// - 設定がないときは何もしない（ローカルモード）
// - プライベートのノートは、端末で暗号化した入れもの（envelope）だけを送る。中身もタイトルもクラウドでは読めない
// - 通常（Googleドライブ）のノートは、本文を Google ドライブに置き、Firestore には一覧用の情報だけを置く
import { getFirebaseConfig, isFirebaseConfigured } from './firebase-config.js';
import { isStorageEnabled, isStorageError, packEnvelope, unpackEnvelope, chunkDocId } from './blobs.js';

export const SDK_VERSION = '13.0.0';
const CDN = 'https://www.gstatic.com/firebasejs/' + SDK_VERSION + '/';

export function cloudConfigured() {
  try { return isFirebaseConfigured(getFirebaseConfig()); } catch { return false; }
}

let fbPromise = null;

/** Firebase を読みこむ（設定がなければ null） */
export function loadFirebase() {
  if (!cloudConfigured()) return Promise.resolve(null);
  if (!fbPromise) fbPromise = (async () => {
    const cfg = getFirebaseConfig();
    const appM = await import(CDN + 'firebase-app.js');
    const authM = await import(CDN + 'firebase-auth.js');
    const fs = await import(CDN + 'firebase-firestore.js');
    const app = appM.initializeApp(cfg);
    const auth = authM.initializeAuth(app, {
      persistence: [authM.indexedDBLocalPersistence, authM.browserLocalPersistence],
      popupRedirectResolver: authM.browserPopupRedirectResolver,
    });
    auth.languageCode = 'ja';
    let db;
    try {
      db = fs.initializeFirestore(app, { localCache: fs.persistentLocalCache({ tabManager: fs.persistentMultipleTabManager() }) });
    } catch { db = fs.getFirestore(app); }
    await auth.authStateReady();
    try { await authM.getRedirectResult(auth); } catch (e) { console.warn('redirect login', e); }
    let st = null;
    if (isStorageEnabled(cfg)) {
      try { st = await import(CDN + 'firebase-storage.js'); } catch (e) { console.warn('Firebase Storage を読みこめませんでした', e); }
    }
    return { app, auth, authM, fs, db, st, storage: st ? st.getStorage(app) : null };
  })().catch((e) => { fbPromise = null; throw e; });
  return fbPromise;
}

export async function watchAuth(cb) {
  const fb = await loadFirebase();
  if (!fb) { cb(null); return () => {}; }
  return fb.authM.onAuthStateChanged(fb.auth, cb);
}

export async function signInGoogle() {
  const fb = await loadFirebase();
  if (!fb) throw new Error('Firebase が設定されていません');
  const p = new fb.authM.GoogleAuthProvider();
  p.setCustomParameters({ prompt: 'select_account' });
  try { return await fb.authM.signInWithPopup(fb.auth, p); }
  catch (e) {
    if (/popup-blocked|operation-not-supported|cancelled-popup/.test(e.code || '') && e.code !== 'auth/cancelled-popup-request') {
      return fb.authM.signInWithRedirect(fb.auth, p);
    }
    throw e;
  }
}

export async function signOutCloud() {
  const fb = await loadFirebase();
  if (fb) await fb.authM.signOut(fb.auth);
}

export class CloudStore {
  constructor(uid) { this.uid = uid; }

  async ctx() {
    const fb = await loadFirebase();
    if (!fb) throw new Error('Firebase が設定されていません');
    return fb;
  }

  /** Firestore のノート一覧（削除ずみも含む） */
  async listNotes() {
    const fb = await this.ctx();
    const snap = await fb.fs.getDocs(fb.fs.collection(fb.db, 'users', this.uid, 'notes'));
    return snap.docs.map((d) => ({ id: d.id, ...d.data() }));
  }

  async putNoteDoc(id, data) {
    const fb = await this.ctx();
    await fb.fs.setDoc(fb.fs.doc(fb.db, 'users', this.uid, 'notes', id), data);
  }

  async getMeta() {
    const fb = await this.ctx();
    const s = await fb.fs.getDoc(fb.fs.doc(fb.db, 'users', this.uid, 'meta', 'vault'));
    return s.exists() ? s.data() : null;
  }

  async putMeta(data) {
    const fb = await this.ctx();
    await fb.fs.setDoc(fb.fs.doc(fb.db, 'users', this.uid, 'meta', 'vault'), data);
  }

  // ---- Storage（enableStorage: true のときだけ。暗号化ずみのバイト列だけ） ----
  async storageAvailable() {
    if (this.storageFailed) return false;
    const fb = await this.ctx();
    return !!fb.storage;
  }

  /** Storage でエラーが出たら、このあとは Firestore だけを使う */
  markStorageFailed(e) {
    this.storageFailed = true;
    console.warn('Firebase Storage が使えないため、プライベートのデータは Firestore に保存します', e?.code || e?.message || e);
  }

  async uploadPrivate(path, bytes) {
    const fb = await this.ctx();
    if (!fb.storage) throw new Error('Firebase Storage が使えません');
    const ref = fb.st.ref(fb.storage, 'users/' + this.uid + '/' + path);
    await fb.st.uploadBytes(ref, bytes, { contentType: 'application/octet-stream' });
  }

  async downloadPrivate(path) {
    const fb = await this.ctx();
    if (!fb.storage) throw new Error('Firebase Storage が使えません');
    const ref = fb.st.ref(fb.storage, 'users/' + this.uid + '/' + path);
    const buf = await fb.st.getBytes(ref, 50 * 1024 * 1024);
    return new Uint8Array(buf);
  }

  async deletePrivate(path) {
    const fb = await this.ctx();
    if (!fb.storage || this.storageFailed) return;
    try { await fb.st.deleteObject(fb.st.ref(fb.storage, 'users/' + this.uid + '/' + path)); }
    catch (e) {
      if (e.code === 'storage/object-not-found') return;
      if (isStorageError(e)) { this.markStorageFailed(e); return; }
      throw e;
    }
  }

  // ---- Firestore のブロブ（大きい暗号化データは users/{uid}/blobs に分けて置く） ----
  async writeChunks(key, chunks, oldCount = 0) {
    const fb = await this.ctx();
    for (const c of chunks) {
      await fb.fs.setDoc(fb.fs.doc(fb.db, 'users', this.uid, 'blobs', c.id), { data: c.data, i: c.i, total: c.total, blobKey: key, updatedAt: Date.now() });
    }
    for (let i = chunks.length; i < oldCount; i++) {
      try { await fb.fs.deleteDoc(fb.fs.doc(fb.db, 'users', this.uid, 'blobs', chunkDocId(key, i))); } catch { /* なければよい */ }
    }
  }

  async readChunks(key, count) {
    const fb = await this.ctx();
    const out = [];
    for (let i = 0; i < count; i++) {
      const s = await fb.fs.getDoc(fb.fs.doc(fb.db, 'users', this.uid, 'blobs', chunkDocId(key, i)));
      if (s.exists()) out.push(s.data());
    }
    return out;
  }

  async deleteChunks(key, count) {
    const fb = await this.ctx();
    for (let i = 0; i < count; i++) {
      try { await fb.fs.deleteDoc(fb.fs.doc(fb.db, 'users', this.uid, 'blobs', chunkDocId(key, i))); } catch { /* なければよい */ }
    }
  }

  /**
   * プライベートの添付（暗号化 envelope）を Firestore に保存する。
   * 置き場所はこれまでと同じ users/{uid}/notes/att-{id}。大きいときは blobs に分ける。
   */
  async putAttachmentEnv(attId, noteId, env, updatedAt) {
    const fb = await this.ctx();
    const ref = fb.fs.doc(fb.db, 'users', this.uid, 'notes', 'att-' + attId);
    const prev = await fb.fs.getDoc(ref);
    const oldCount = prev.exists() && prev.data().chunked ? Number(prev.data().chunks || 0) : 0;
    const key = 'att-' + String(attId).replace(/[^A-Za-z0-9_-]/g, '_');
    const { meta, chunks } = packEnvelope(key, env);
    await this.writeChunks(key, chunks, oldCount);
    const doc = { tier: 'private', attachment: true, noteId, updatedAt, ...meta };
    if (!meta.enc) doc.enc = fb.fs.deleteField();
    await fb.fs.setDoc(ref, doc, { merge: true });
  }

  /** Firestore から添付の envelope を読む。なければ null */
  async getAttachmentEnv(attId, docs) {
    const list = docs || await this.listNotes();
    const d = list.find((x) => x.id === 'att-' + attId);
    if (!d) return null;
    if (d.enc) return d.enc;
    if (d.chunked) return unpackEnvelope(d, await this.readChunks(d.blobKey || ('att-' + attId), Number(d.chunks || 0)));
    return null;
  }

  /** プライベートのノート本体が大きすぎて Firestore の1ドキュメントに入らないとき、blobs に分けて保存する */
  async putNoteEnvChunked(noteId, env, baseDoc) {
    const fb = await this.ctx();
    const ref = fb.fs.doc(fb.db, 'users', this.uid, 'notes', noteId);
    const prev = await fb.fs.getDoc(ref);
    const oldCount = prev.exists() && prev.data().chunked ? Number(prev.data().chunks || 0) : 0;
    const key = 'note-' + String(noteId).replace(/[^A-Za-z0-9_-]/g, '_');
    const { meta, chunks } = packEnvelope(key, env);
    if (!chunks.length) { await fb.fs.setDoc(ref, { ...baseDoc, enc: env, chunked: false }); return; }
    await this.writeChunks(key, chunks, oldCount);
    await fb.fs.setDoc(ref, { ...baseDoc, ...meta, enc: fb.fs.deleteField() });
  }

  async getNoteEnvChunked(d) {
    if (!d?.chunked) return null;
    return unpackEnvelope(d, await this.readChunks(d.blobKey || ('note-' + d.id), Number(d.chunks || 0)));
  }
}

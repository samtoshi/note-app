// Firebase（Google ログイン ＋ Firestore のメタデータ同期 ＋ Storage の暗号化プライベートデータ）
// - 設定がないときは何もしない（ローカルモード）
// - プライベートのノートは、端末で暗号化した入れもの（envelope）だけを送る。中身もタイトルもクラウドでは読めない
// - 通常（Googleドライブ）のノートは、本文を Google ドライブに置き、Firestore には一覧用の情報だけを置く
import { getFirebaseConfig, isFirebaseConfigured } from './firebase-config.js';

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
    if (cfg.storageBucket) {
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

  // ---- Storage（暗号化ずみのバイト列だけ） ----
  async storageAvailable() { const fb = await this.ctx(); return !!fb.storage; }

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
    if (!fb.storage) return;
    try { await fb.st.deleteObject(fb.st.ref(fb.storage, 'users/' + this.uid + '/' + path)); }
    catch (e) { if (e.code !== 'storage/object-not-found') throw e; }
  }
}

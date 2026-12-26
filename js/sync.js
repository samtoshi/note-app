// 同期：端末の IndexedDB をいつも正として、クラウド（Firebase / Google ドライブ）と合わせる
// - プライベート：ノートの中身と添付を端末で暗号化してから Firestore へ（大きい添付は blobs に分けて保存）
// - Firebase Storage は設定で enableStorage: true にしたときだけ使い、storage/* のエラーが出たら Firestore に切りかえる
// - 通常：ノートの JSON と添付を Google ドライブのアプリ専用フォルダへ。Firestore があれば一覧用の情報も置く
// - 同じノートが両方で変わっていたら、updatedAt が新しいほうを使う
import { encryptJSON, decryptJSON, encryptBytes, decryptBytes } from './crypto.js';
import { noteForCloud } from './notes.js';
import { isStorageError, CHUNK_CHARS } from './blobs.js';

const te = new TextEncoder();
const td = new TextDecoder();

export class SyncEngine {
  /**
   * db: NoteDB, vault: Vault
   * getCloud: () => CloudStore | null（ログイン中のみ）
   * drive: GoogleDrive
   */
  constructor({ db, vault, getCloud, drive, onStatus }) {
    this.db = db;
    this.vault = vault;
    this.getCloud = getCloud;
    this.drive = drive;
    this.onStatus = onStatus || (() => {});
    this.running = null;
    this.timer = null;
    this.last = { at: 0, message: '', error: '' };
  }

  status(message, error = '') {
    this.last = { at: Date.now(), message, error };
    try { this.onStatus(this.last); } catch {}
  }

  /** 少し待ってから同期（連続保存をまとめる） */
  schedule(ms = 2500) {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.sync().catch(() => {}), ms);
  }

  sync() {
    if (this.running) return this.running;
    this.running = this.run().finally(() => { this.running = null; });
    return this.running;
  }

  async run() {
    const cloud = this.getCloud?.() || null;
    const driveOk = !!(this.drive && this.drive.connected);
    if (!cloud && !driveOk) { this.status('ローカルモード（この端末に保存）'); return this.last; }
    this.status('同期中…');
    const errors = [];
    try {
      if (cloud) await this.syncKeyMeta(cloud).catch((e) => errors.push('鍵情報: ' + e.message));
      const remote = new Map();
      if (cloud) {
        for (const d of await cloud.listNotes()) { if (d.attachment) continue; remote.set(d.id, { src: 'firestore', doc: d }); }
      }
      let driveFiles = [];
      if (driveOk) {
        driveFiles = await this.drive.listFiles();
        for (const f of driveFiles) {
          const m = /^note-(.+)\.json$/.exec(f.name || '');
          if (!m) continue;
          const id = m[1];
          const updatedAt = Number(f.appProperties?.updatedAt || 0) || Date.parse(f.modifiedTime) || 0;
          const deleted = f.appProperties?.deleted === '1';
          const prev = remote.get(id);
          if (!prev || prev.src !== 'firestore') remote.set(id, { src: 'drive', file: f, updatedAt, deleted });
          else prev.driveFile = f;
        }
      }
      const locals = new Map((await this.db.getAllNotes()).map((n) => [n.id, n]));

      // 1) クラウド → 端末
      for (const [id, r] of remote) {
        const local = locals.get(id);
        try {
          if (r.src === 'firestore') {
            const d = r.doc;
            const rUpdated = Number(d.updatedAt || 0);
            if (local && !local._dirty && (local.updatedAt || 0) >= rUpdated) continue;
            if (local && local._dirty && (local.updatedAt || 0) >= rUpdated) continue;
            if (d.tier === 'private') {
              if (d.deleted) { await this.applyRemote(local, { id, deleted: true, deletedAt: rUpdated, updatedAt: rUpdated, tier: 'private', title: '', body: '', tags: [], attachments: [], type: local?.type || 'memo', createdAt: local?.createdAt || rUpdated }); continue; }
              if (!this.vault.unlocked) continue; // ロック中はあとで
              let env = d.enc || null;
              if (!env && d.chunked && cloud.getNoteEnvChunked) env = await cloud.getNoteEnvChunked(d);
              if (!env && d.storagePath && (await cloud.storageAvailable())) {
                try { env = JSON.parse(td.decode(await cloud.downloadPrivate(d.storagePath))); }
                catch (e) {
                  if (!isStorageError(e) && e.code !== 'storage/object-not-found') throw e;
                  cloud.markStorageFailed?.(e);
                  env = null;
                }
              }
              if (!env) continue;
              const note = await decryptJSON(this.vault.requireKey(), env);
              await this.applyRemote(local, { ...note, id, tier: 'private' });
              await this.pullPrivateAttachments(cloud, note);
            } else {
              // 通常：本文はドライブ、なければ Firestore の内容
              let note = null;
              const fileId = d.driveFileId || r.driveFile?.id;
              if (driveOk && fileId && !d.deleted) { try { note = await this.drive.downloadJSON(fileId); } catch (e) { errors.push(e.message); } }
              if (!note && d.note) note = d.note;
              if (d.deleted) note = { ...(local || {}), id, deleted: true, deletedAt: rUpdated, updatedAt: rUpdated, tier: 'drive' };
              if (!note) continue;
              await this.applyRemote(local, { ...note, id, tier: 'drive', updatedAt: rUpdated || note.updatedAt });
              if (driveOk && !d.deleted) await this.pullDriveAttachments(driveFiles, id);
            }
          } else if (r.src === 'drive') {
            if (local && (local.updatedAt || 0) >= r.updatedAt && !local._dirty) continue;
            if (local && local._dirty && (local.updatedAt || 0) >= r.updatedAt) continue;
            if (r.deleted) { await this.applyRemote(local, { ...(local || { title: '', body: '', tags: [], attachments: [], type: 'memo', createdAt: r.updatedAt }), id, deleted: true, updatedAt: r.updatedAt, tier: 'drive' }); continue; }
            const note = await this.drive.downloadJSON(r.file.id);
            await this.applyRemote(local, { ...note, id, tier: 'drive' });
            await this.pullDriveAttachments(driveFiles, id);
          }
        } catch (e) {
          if (e.code === 'decrypt-failed') errors.push('プライベートのノートを復号できませんでした（別の鍵で暗号化されています。鍵のバックアップを読みこんでください）');
          else errors.push(e.message);
        }
      }

      // 2) 端末 → クラウド
      const after = await this.db.getAllNotes();
      for (const n of after) {
        const r = remote.get(n.id);
        const remoteUpdated = r ? (r.src === 'firestore' ? Number(r.doc.updatedAt || 0) : r.updatedAt) : -1;
        const needsPush = n._dirty || !r || (n.updatedAt || 0) > remoteUpdated;
        if (!needsPush) continue;
        try {
          await this.pushNote(n, { cloud, driveOk, remote: r, driveFiles });
        } catch (e) {
          if (e.code !== 'locked') errors.push(e.message);
        }
      }
      const uniq = [...new Set(errors)];
      this.status(uniq.length ? '同期で一部エラー' : '同期しました', uniq.slice(0, 3).join(' / '));
    } catch (e) {
      this.status('同期できませんでした', e.message);
    }
    return this.last;
  }

  async applyRemote(local, note) {
    const clean = { ...(local || {}), ...note, _dirty: false };
    delete clean.enc;
    await this.db.putNote(clean);
  }

  async pushNote(n, { cloud, driveOk, remote, driveFiles }) {
    const payload = noteForCloud(n);
    if (n.tier === 'private') {
      if (!cloud) return; // プライベートは Firebase にだけ置く（ドライブには置かない）
      if (n.deleted) {
        await cloud.putNoteDoc(n.id, { tier: 'private', updatedAt: n.updatedAt, deleted: true });
        if (await cloud.storageAvailable()) await cloud.deletePrivate('notes/' + n.id + '.enc').catch(() => {});
        await this.db.putNote({ ...n, _dirty: false });
        return;
      }
      if (!this.vault.unlocked) { const e = new Error('locked'); e.code = 'locked'; throw e; }
      const env = await encryptJSON(this.vault.requireKey(), payload, { kind: 'note' });
      const doc = { tier: 'private', updatedAt: n.updatedAt, deleted: false };
      let inStorage = false;
      if (await cloud.storageAvailable()) {
        try {
          await cloud.uploadPrivate('notes/' + n.id + '.enc', te.encode(JSON.stringify(env)));
          doc.storagePath = 'notes/' + n.id + '.enc';
          inStorage = true;
        } catch (e) {
          if (!isStorageError(e)) throw e;
          cloud.markStorageFailed?.(e); // Storage がだめなら Firestore に置く
        }
      }
      const big = !inStorage && JSON.stringify(env).length > CHUNK_CHARS;
      if (!inStorage && !big) doc.enc = env;
      for (const a of n.attachments || []) {
        const att = await this.db.getAttachment(a.id);
        if (!att || att._syncedPrivate) continue;
        const bytes = new Uint8Array(await att.blob.arrayBuffer());
        const aenv = await encryptBytes(this.vault.requireKey(), bytes, { kind: 'attachment', mime: att.mime || 'image/jpeg' });
        let attInStorage = false;
        if (await cloud.storageAvailable()) {
          try { await cloud.uploadPrivate('attachments/' + a.id + '.enc', te.encode(JSON.stringify(aenv))); attInStorage = true; }
          catch (e) {
            if (!isStorageError(e)) throw e;
            cloud.markStorageFailed?.(e);
          }
        }
        if (!attInStorage) await this.putAttachmentFirestore(cloud, a.id, n.id, aenv, n.updatedAt);
        await this.db.putAttachment({ ...att, _syncedPrivate: true });
      }
      if (big && cloud.putNoteEnvChunked) await cloud.putNoteEnvChunked(n.id, env, doc);
      else await cloud.putNoteDoc(n.id, doc);
      // 以前ドライブにあったなら消す
      if (driveOk && remote?.driveFile) await this.drive.deleteFile(remote.driveFile.id).catch(() => {});
    } else {
      let driveFileId = remote?.doc?.driveFileId || remote?.driveFile?.id || remote?.file?.id || null;
      if (driveOk) {
        if (n.deleted) {
          if (driveFileId) await this.drive.upload('note-' + n.id + '.json', JSON.stringify({ id: n.id, deleted: true, updatedAt: n.updatedAt }), 'application/json', { noteId: n.id, updatedAt: String(n.updatedAt), deleted: '1' }, driveFileId);
        } else {
          const up = await this.drive.upload('note-' + n.id + '.json', JSON.stringify(payload), 'application/json', { noteId: n.id, updatedAt: String(n.updatedAt), deleted: '0' }, driveFileId);
          driveFileId = up.id;
          for (const a of n.attachments || []) {
            const att = await this.db.getAttachment(a.id);
            if (!att || att._syncedDrive) continue;
            const existing = (driveFiles || []).find((f) => f.name === 'att-' + a.id)?.id || null;
            await this.drive.upload('att-' + a.id, att.blob, att.mime || 'image/jpeg', { noteId: n.id, attId: a.id }, existing);
            await this.db.putAttachment({ ...att, _syncedDrive: true });
          }
        }
      }
      if (cloud) {
        const doc = { tier: 'drive', updatedAt: n.updatedAt, deleted: !!n.deleted, driveFileId };
        if (!driveOk || !driveFileId) doc.note = payload; // ドライブ未接続なら Firestore に内容を置く
        await cloud.putNoteDoc(n.id, doc);
      } else if (!driveOk) {
        return;
      }
      // 以前プライベートだったなら消す
      if (cloud && remote?.doc?.tier === 'private') if (await cloud.storageAvailable()) await cloud.deletePrivate('notes/' + n.id + '.enc').catch(() => {});
    }
    await this.db.putNote({ ...n, _dirty: false });
  }

  /** 添付を Firestore に置く（大きいものは blobs に分ける） */
  async putAttachmentFirestore(cloud, attId, noteId, env, updatedAt) {
    if (cloud.putAttachmentEnv) { await cloud.putAttachmentEnv(attId, noteId, env, updatedAt); return; }
    await cloud.putNoteDoc('att-' + attId, { tier: 'private', attachment: true, noteId, updatedAt, enc: env });
  }

  async pullPrivateAttachments(cloud, note) {
    for (const a of note.attachments || []) {
      if (await this.db.getAttachment(a.id)) continue;
      try {
        // まず Firestore（標準の置き場所）。なければ Storage（enableStorage: true のときだけ）
        let env = null;
        if (cloud.getAttachmentEnv) env = await cloud.getAttachmentEnv(a.id);
        else { const docs = await cloud.listNotes(); env = docs.find((d) => d.id === 'att-' + a.id)?.enc; }
        if (!env && (await cloud.storageAvailable())) {
          try { env = JSON.parse(td.decode(await cloud.downloadPrivate('attachments/' + a.id + '.enc'))); }
          catch (e) {
            if (e?.code !== 'storage/object-not-found') {
              if (!isStorageError(e)) throw e;
              cloud.markStorageFailed?.(e);
            }
            env = null;
          }
        }
        if (!env) continue;
        const bytes = await decryptBytes(this.vault.requireKey(), env);
        await this.db.putAttachment({ id: a.id, noteId: note.id, blob: new Blob([bytes], { type: a.mime || env.mime || 'image/jpeg' }), mime: a.mime || 'image/jpeg', name: a.name || '', _syncedPrivate: true });
      } catch (e) { console.warn('添付を取得できませんでした', e); }
    }
  }

  async pullDriveAttachments(files, noteId) {
    for (const f of files || []) {
      if (f.appProperties?.noteId !== noteId || !f.appProperties?.attId) continue;
      const attId = f.appProperties.attId;
      if (await this.db.getAttachment(attId)) continue;
      try {
        const blob = await this.drive.downloadBlob(f.id);
        await this.db.putAttachment({ id: attId, noteId, blob, mime: blob.type || f.mimeType || 'image/jpeg', name: f.name, _syncedDrive: true });
      } catch (e) { console.warn('ドライブの添付を取得できませんでした', e); }
    }
  }

  /** 鍵の情報（合言葉モードの salt など。秘密は含まない）を合わせる */
  async syncKeyMeta(cloud) {
    const remote = await cloud.getMeta();
    const localDesc = this.vault.keyDescriptor();
    const changedAt = this.vault.meta?.updatedAt || this.vault.meta?.createdAt || 0;
    if (remote?.key && remote.key.mode === 'passphrase' && this.vault.mode === 'device' && (remote.updatedAt || 0) >= changedAt && !(await this.hasPrivateNotes())) {
      // 別の端末で合言葉が設定されていて、この端末にまだプライベートのノートがない → 合わせる
      this.vault.meta = { mode: 'passphrase', salt: remote.key.salt, iter: remote.key.iter, check: remote.key.check, lockOnStart: true, updatedAt: remote.updatedAt };
      await this.vault.saveMeta();
      this.vault.lock();
      return;
    }
    if (localDesc && (!remote || JSON.stringify(remote.key) !== JSON.stringify(localDesc))) {
      await cloud.putMeta({ key: localDesc, updatedAt: changedAt || Date.now() });
    }
  }

  async hasPrivateNotes() {
    return (await this.db.getAllNotes()).some((n) => n.tier === 'private' && !n.deleted);
  }

  /** 鍵を変えたとき：プライベートのノートと添付を送り直す */
  async markPrivateDirty() {
    const notes = await this.db.getAllNotes();
    await this.db.putNotes(notes.filter((n) => n.tier === 'private').map((n) => ({ ...n, _dirty: true })));
    for (const a of await this.db.allAttachments()) if (a._syncedPrivate) await this.db.putAttachment({ ...a, _syncedPrivate: false });
  }
}

// 暗号化ずみのプライベートデータ（ノート・添付）を Firestore に置くための道具
// - Firebase Storage は無料プラン（Spark）では使えないので、標準では Firestore だけを使う
// - Firestore の1ドキュメントは 1 MiB まで。暗号化して base64 にした文字列が長いときは、
//   users/{uid}/blobs/{id}__{n} に分けて保存する（セキュリティルールは users/{uid} 以下すべてに効く）

/** 1チャンクの最大文字数（base64 は1文字=1バイト。ほかの項目のぶん余裕をとって約 700 KB） */
export const CHUNK_CHARS = 700_000;

/** Firebase Storage を使う設定かどうか。標準は使わない（enableStorage: true を書いたときだけ） */
export function isStorageEnabled(cfg) {
  return !!(cfg && cfg.enableStorage === true && cfg.storageBucket);
}

/** storage/* のエラーか（Storage が無効・権限なし・通信失敗など） */
export function isStorageError(e) {
  const code = String(e?.code || '');
  if (code.startsWith('storage/')) return true;
  return /Firebase Storage/i.test(String(e?.message || ''));
}

export function splitString(s, size = CHUNK_CHARS) {
  const str = String(s);
  if (str.length <= size) return [str];
  const out = [];
  for (let i = 0; i < str.length; i += size) out.push(str.slice(i, i + size));
  return out;
}

export function joinChunks(parts) {
  return parts.map((p) => (typeof p === 'string' ? p : String(p?.data ?? ''))).join('');
}

/** ブロブの置き場所の名前（Firestore のドキュメント ID に使える文字だけにする） */
export function blobKey(kind, id) {
  return (kind + '-' + String(id)).replace(/[^A-Za-z0-9_-]/g, '_');
}

export function chunkDocId(key, i) { return key + '__' + i; }

/**
 * 暗号化 envelope を Firestore に保存する形にする
 * 戻り値 { meta, chunks } meta は本体ドキュメントに入れる項目、chunks は blobs に入れる [{ id, data, i, total }]
 */
export function packEnvelope(key, env, size = CHUNK_CHARS) {
  const json = JSON.stringify(env);
  const parts = splitString(json, size);
  if (parts.length === 1) return { meta: { enc: env, chunked: false, chunks: 0, blobKey: key }, chunks: [] };
  return {
    meta: { chunked: true, chunks: parts.length, blobKey: key },
    chunks: parts.map((data, i) => ({ id: chunkDocId(key, i), data, i, total: parts.length })),
  };
}

/** 本体ドキュメントの項目と、読みこんだチャンクから envelope をもどす。なければ null */
export function unpackEnvelope(meta, chunkDocs = []) {
  if (!meta) return null;
  if (meta.enc) return meta.enc;
  if (!meta.chunked) return null;
  const n = Number(meta.chunks || 0);
  const byIndex = new Map(chunkDocs.map((c) => [Number(c.i), c.data]));
  const parts = [];
  for (let i = 0; i < n; i++) {
    if (!byIndex.has(i)) return null; // まだ全部そろっていない
    parts.push(byIndex.get(i));
  }
  try { return JSON.parse(joinChunks(parts)); } catch { return null; }
}

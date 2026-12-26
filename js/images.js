// 画像の縮小・圧縮（保存を速く・軽くする）。ブラウザだけで動く。

export const MAX_EDGE = 1600;
export const QUALITY = 0.82;

export function fitSize(w, h, maxEdge = MAX_EDGE) {
  if (!w || !h) return { width: w || 0, height: h || 0 };
  const m = Math.max(w, h);
  if (m <= maxEdge) return { width: w, height: h };
  const r = maxEdge / m;
  return { width: Math.round(w * r), height: Math.round(h * r) };
}

async function loadBitmap(blob) {
  if (globalThis.createImageBitmap) {
    try { return await createImageBitmap(blob, { imageOrientation: 'from-image' }); } catch { /* fallthrough */ }
  }
  const url = URL.createObjectURL(blob);
  try {
    const img = new Image();
    img.src = url;
    await img.decode();
    return img;
  } finally { setTimeout(() => URL.revokeObjectURL(url), 10000); }
}

/**
 * 画像を長い辺 maxEdge 以下にして JPEG にする（透過のある PNG でも写真なら JPEG で十分軽い）
 * 戻り値: { blob, width, height, mime, name }
 */
export async function compressImage(file, { maxEdge = MAX_EDGE, quality = QUALITY } = {}) {
  const name = (file.name || 'image').replace(/\.[^.]+$/, '') + '.jpg';
  try {
    const bmp = await loadBitmap(file);
    const w = bmp.width || bmp.naturalWidth, h = bmp.height || bmp.naturalHeight;
    const size = fitSize(w, h, maxEdge);
    const canvas = document.createElement('canvas');
    canvas.width = size.width; canvas.height = size.height;
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, size.width, size.height);
    ctx.drawImage(bmp, 0, 0, size.width, size.height);
    bmp.close?.();
    const blob = await new Promise((res) => canvas.toBlob(res, 'image/jpeg', quality));
    if (!blob) throw new Error('toBlob failed');
    // 小さい画像は元のほうが軽いこともある
    if (file.size && blob.size > file.size && Math.max(w, h) <= maxEdge && /image\/(jpeg|webp|png)/.test(file.type)) {
      return { blob: file, width: w, height: h, mime: file.type, name: file.name || name };
    }
    return { blob, width: size.width, height: size.height, mime: 'image/jpeg', name };
  } catch (e) {
    console.warn('画像を圧縮できませんでした。元のまま保存します', e);
    return { blob: file, width: 0, height: 0, mime: file.type || 'application/octet-stream', name: file.name || 'file' };
  }
}

export function blobToDataURL(blob) {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(r.result);
    r.onerror = () => reject(r.error);
    r.readAsDataURL(blob);
  });
}

export async function blobToBytes(blob) {
  if (blob instanceof Uint8Array) return blob;
  if (blob instanceof ArrayBuffer) return new Uint8Array(blob);
  return new Uint8Array(await blob.arrayBuffer());
}

export function formatBytes(n) {
  if (n == null) return '';
  if (n < 1024) return n + ' B';
  if (n < 1024 * 1024) return (n / 1024).toFixed(0) + ' KB';
  return (n / 1024 / 1024).toFixed(1) + ' MB';
}

// Android の「戻る」ボタン・ブラウザの戻るで、アプリを離れずに開いている画面（シート・ノート・設定・マップなど）を閉じる
// - 画面の状態から「いま開いている層」の一覧を作り（readLayers）、履歴の段数をそれに合わせる
// - 層が増えたら history.pushState、画面のボタンで閉じたら history.go(-n)（その popstate は無視）
// - 戻るボタンで popstate が来たら、履歴の段数より上の層を closeLayer で閉じる
// - DOM には直接触らない（テストでは history と層の読み書きを差し替えられる）

export const ROOT_STATE_KEY = 'noteAppDepth';

export function sameLayers(a, b) {
  return a.length === b.length && a.every((x, i) => x === b[i]);
}

function commonPrefix(a, b) {
  let i = 0;
  while (i < a.length && i < b.length && a[i] === b[i]) i++;
  return i;
}

export class BackNav {
  /**
   * @param {object} o
   * @param {History} o.history
   * @param {() => string[]} o.readLayers いま開いている層（下から上へ）
   * @param {(id: string) => void} o.closeLayer 戻るボタンで層を閉じる
   * @param {(fn: Function) => void} [o.schedule] 同期をまとめる（既定：Promise のマイクロタスク）
   */
  constructor({ history, readLayers, closeLayer, schedule, shrinkDelayMs = 80, setTimer, clearTimer }) {
    this.history = history;
    this.readLayers = readLayers;
    this.closeLayer = closeLayer;
    this.schedule = schedule || ((fn) => Promise.resolve().then(fn));
    this.stack = [];
    this.ignorePops = 0;     // 自分で history.go(-n) したときに来る popstate の数
    this.closingFromBack = false;
    this.scheduled = false;
    this.started = false;
    this.shrinkDelayMs = shrinkDelayMs;
    this.setTimer = setTimer || ((fn, ms) => setTimeout(fn, ms));
    this.clearTimer = clearTimer || ((id) => clearTimeout(id));
    this.deferredShrink = false;
    this.shrinkingNow = false;
    this.shrinkTimer = null;
  }

  cancelDeferredShrink() {
    if (this.shrinkTimer != null) this.clearTimer(this.shrinkTimer);
    this.shrinkTimer = null;
    this.deferredShrink = false;
  }

  get depth() { return this.stack.length; }

  /** 起動時：いまの履歴の項目を「根っこ」（段数 0）にする */
  start() {
    if (this.started) return;
    this.started = true;
    try {
      const cur = this.history.state;
      this.history.replaceState({ ...(cur && typeof cur === 'object' ? cur : {}), noteAppDepth: 0, noteAppLayer: null }, '');
    } catch { /* 履歴が使えなくてもアプリは動く */ }
    this.stack = [];
    this.sync();
  }

  /** 画面が変わったときに呼ぶ（何度呼んでもよい。まとめて 1 回同期する） */
  requestSync() {
    if (this.scheduled) return;
    this.scheduled = true;
    this.schedule(() => { this.scheduled = false; this.sync(); });
  }

  pushOne(id) {
    this.stack.push(id);
    try { this.history.pushState({ noteAppLayer: id, noteAppDepth: this.stack.length }, ''); } catch { /* ignore */ }
  }

  /** 履歴の段数を、いま開いている層に合わせる */
  sync() {
    if (!this.started) return;
    if (this.ignorePops > 0) return; // 自分で戻している途中。終わったらもう一度同期する
    const want = this.readLayers();
    if (this.deferredShrink) {
      if (sameLayers(want, this.stack)) { this.cancelDeferredShrink(); return; }
      const pp = commonPrefix(want, this.stack);
      const stillShrunk = pp === want.length && want.length < this.stack.length;
      if (stillShrunk) return; // まだ減ったまま。タイマーが履歴を戻す
      // 待っている間に別の画面が開いた（例：作成メニュー → メモ）。history.go(-n) は使わない
      this.cancelDeferredShrink();
    }
    if (sameLayers(want, this.stack)) return;
    const p = commonPrefix(want, this.stack);
    if (p === this.stack.length) {
      // 層が増えた：増えたぶんだけ履歴を積む
      for (let i = p; i < want.length; i++) this.pushOne(want[i]);
      return;
    }
    if (p === want.length) {
      // 画面のボタンなどで層が閉じた：すぐには履歴を戻さず、少し待つ。
      // 作成メニュー（シート）を閉じてすぐメモ編集などを開くと、いったん層が 0 になってから増える。
      // ここで history.go(-n) すると、あとから届く popstate より先に新しい画面を pushState してしまい、
      // ブラウザによっては新しい画面の履歴が戻されて閉じてしまう。待つ間に開き直したら置きかえで済ませる。
      if (this.shrinkDelayMs > 0 && !this.deferredShrink && !this.shrinkingNow) {
        this.deferredShrink = true;
        this.shrinkTimer = this.setTimer(() => { this.shrinkTimer = null; this.flushShrink(); }, this.shrinkDelayMs);
        return;
      }
      const n = this.stack.length - want.length;
      this.stack = want.slice();
      this.goBack(n);
      return;
    }
    if (want.length === this.stack.length && p === want.length - 1) {
      // いちばん上の層が入れかわった（例：作成メニュー → レシート）：履歴は増やさず置きかえる
      this.stack = want.slice();
      try { this.history.replaceState({ noteAppLayer: want[want.length - 1], noteAppDepth: want.length }, ''); } catch { /* ignore */ }
      return;
    }
    // それ以外の入れかわり：共通部分まで戻してから、終わったあとで積み直す
    const n = this.stack.length - p;
    this.stack = this.stack.slice(0, p);
    this.goBack(n);
  }

  /** 待っても層が減ったままなら、そのぶん履歴を戻す */
  flushShrink() {
    if (!this.deferredShrink) return;
    this.deferredShrink = false;
    this.shrinkingNow = true;
    try { this.sync(); } finally { this.shrinkingNow = false; }
  }

  goBack(n) {
    if (n <= 0) return;
    this.ignorePops += 1; // history.go(-n) の popstate は 1 回だけ
    try { this.history.go(-n); } catch { this.ignorePops -= 1; }
  }

  /** popstate。true を返したら、アプリ内の層を閉じた（アプリは離れない） */
  onPopState(ev) {
    this.cancelDeferredShrink();
    if (this.ignorePops > 0) {
      this.ignorePops -= 1;
      // 戻している間に画面が変わっていたら合わせる
      this.sync();
      return true;
    }
    const st = ev && ev.state;
    const target = st && typeof st.noteAppDepth === 'number' ? st.noteAppDepth : 0;
    if (target >= this.stack.length) {
      // 「進む」など。画面はそのまま
      return false;
    }
    this.closingFromBack = true;
    try {
      while (this.stack.length > target) {
        const id = this.stack.pop();
        try { this.closeLayer(id); } catch (e) { console.warn('back-nav close', id, e); }
      }
    } finally {
      this.closingFromBack = false;
    }
    // 閉じた結果、別の層が見えるようになった場合などに合わせる
    this.sync();
    return true;
  }
}

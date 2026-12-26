// 音声入力（Web Speech API）
// - 日本語（ja-JP）、途中経過（interimResults）も返す
// - 対応していないブラウザでは isSpeechSupported() が false になり、画面は案内を出すだけ（エラーにしない）

export function getSpeechRecognitionCtor(win = globalThis) {
  return win?.SpeechRecognition || win?.webkitSpeechRecognition || null;
}

export function isSpeechSupported(win = globalThis) {
  return !!getSpeechRecognitionCtor(win);
}

/** 認識結果を「確定した文」と「途中の文」に分ける */
export function splitResults(event) {
  let finalText = '';
  let interim = '';
  const results = event?.results || [];
  const start = event?.resultIndex || 0;
  for (let i = start; i < results.length; i++) {
    const r = results[i];
    const t = r?.[0]?.transcript || '';
    if (r?.isFinal) finalText += t; else interim += t;
  }
  return { finalText, interim };
}

/** 本文の指定位置（カーソル）に文字を入れる。位置がなければ末尾 */
export function insertText(base, text, start, end) {
  const s = String(base ?? '');
  const t = String(text ?? '');
  const a = Number.isInteger(start) ? Math.max(0, Math.min(start, s.length)) : s.length;
  const b = Number.isInteger(end) ? Math.max(a, Math.min(end, s.length)) : a;
  return { text: s.slice(0, a) + t + s.slice(b), caret: a + t.length };
}

/** 音声認識のエラーコードを日本語の案内にする */
export function speechErrorMessage(code) {
  switch (code) {
    case 'not-allowed':
    case 'service-not-allowed':
      return 'マイクの使用が許可されていません。ブラウザの設定でマイクを許可してください';
    case 'no-speech':
      return '音声が聞き取れませんでした。もう一度お試しください';
    case 'audio-capture':
      return 'マイクが見つかりません';
    case 'network':
      return '音声認識のサービスにつながりませんでした（ネット接続を確認してください）';
    case 'aborted':
      return '';
    case 'language-not-supported':
      return 'この言語の音声入力には対応していません';
    default:
      return '音声入力でエラーが起きました' + (code ? '（' + code + '）' : '');
  }
}

/**
 * 音声入力のセッション
 * handlers: { onInterim(text), onFinal(text), onStart(), onEnd(), onError(message, code) }
 */
export class Dictation {
  constructor(handlers = {}, win = globalThis) {
    this.h = handlers;
    this.win = win;
    this.rec = null;
    this.active = false;
    this.wantStop = false;
  }

  get supported() { return isSpeechSupported(this.win); }
  get listening() { return this.active; }

  start() {
    const Ctor = getSpeechRecognitionCtor(this.win);
    if (!Ctor) { this.h.onError?.('このブラウザは音声入力に対応していません。Android の Chrome か、PC の Chrome / Edge をお使いください', 'unsupported'); return false; }
    if (this.active) return true;
    const rec = new Ctor();
    rec.lang = 'ja-JP';
    rec.interimResults = true;
    rec.continuous = true;
    rec.maxAlternatives = 1;
    this.wantStop = false;
    rec.onstart = () => { this.active = true; this.h.onStart?.(); };
    rec.onresult = (e) => {
      const { finalText, interim } = splitResults(e);
      if (finalText) this.h.onFinal?.(finalText);
      this.h.onInterim?.(interim);
    };
    rec.onerror = (e) => {
      const code = e?.error || '';
      if (code === 'no-speech' && !this.wantStop) return; // 続けて聞く
      const msg = speechErrorMessage(code);
      if (msg) this.h.onError?.(msg, code);
      if (code !== 'no-speech') this.wantStop = true;
    };
    rec.onend = () => {
      // continuous でも途中で止まることがあるので、ユーザーが止めるまでは再開する
      if (!this.wantStop && this.active) {
        try { rec.start(); return; } catch { /* 再開できなければ終了 */ }
      }
      this.active = false;
      this.rec = null;
      this.h.onInterim?.('');
      this.h.onEnd?.();
    };
    this.rec = rec;
    try { rec.start(); this.active = true; return true; }
    catch (e) { this.active = false; this.h.onError?.('音声入力を始められませんでした', 'start-failed'); return false; }
  }

  stop() {
    this.wantStop = true;
    try { this.rec?.stop(); } catch { /* ignore */ }
    if (!this.rec) { this.active = false; this.h.onEnd?.(); }
  }

  toggle() { if (this.active) { this.stop(); return false; } return this.start(); }
}

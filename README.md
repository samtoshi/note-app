# ノート（個人用） 🗒️

メモ・場所・ブックマーク・レシートをまとめる、Evernote 風の個人用ノートアプリ（PWA）です。
このリポジトリにはアプリ本体（画面とプログラム）だけが入っていて、ノートのデータは入っていません。

- 公開URL：https://samtoshi.github.io/note-app/
- 設定なしでも **ローカルモード**（この端末に保存）で使えます

## できること

- ダークテーマ（オブシディアン／チャコール＋アンバーゴールド）
- プライベートのノートとピンは、右上（スマホは下のドックの右）の「プライベート表示」にチェックを入れたときだけ表示。起動時はいつも OFF
- 🎙️ 音声入力（ノート編集画面と、スマホの下のドック・サイドバー）
- スマホでは検索・プライベート表示・操作ボタン・タブを下のドックに配置

- ノートの作成・編集・削除（タイトル・本文・タグ・画像）。種類：📝 メモ / 📍 場所 / 🔖 ブックマーク / 🧾 レシート
- 画像は端末で縮小・圧縮して保存。PC では Ctrl+V でスクリーンショットを貼りつけ
- すぐに探せる検索（タイトル・本文・タグ・場所の名前・店名）と、種類・ジャンル・保存先でのしぼりこみ
- 保存先は2種類：**🔒 プライベート（暗号化）** と **☁️ 通常（Googleドライブ）**。初期値はプライベート（設定で変更可）。一覧ではバッジで見分けられます
- プライベートは端末の中で AES-GCM 256ビットで暗号化してからクラウドへ。合言葉（PBKDF2）または端末の鍵。ロック・解除、鍵のバックアップと読みこみ
- 🗺️ ジャンル別マイマップ（Leaflet + OpenStreetMap）：現在地、近くのお店の検索、地図をタップしてピン、ジャンルごとの色分けと絞りこみ、「Googleマップでナビ」
- 📲 Android の共有ボタンから URL やスクリーンショットを受け取り（Web Share Target）
- 🧾 レシート撮影（カメラ・日付・店名・金額・メモ）
- Google ログイン（Firebase）と同期、Google ドライブ連携（設定したときだけ）
- オフラインでも閲覧・編集できます

設定の手順は [docs/SETUP.md](docs/SETUP.md)。

## 開発

ビルド不要の静的サイト（HTML / CSS / JavaScript モジュール）。Firebase JS SDK と Leaflet は CDN から読みます。

```sh
python3 -m http.server   # http://localhost:8000
npm test                 # 暗号化・ノートの作成/検索/しぼりこみ・マップ・共有の受け取りのテスト
```

| ファイル | 役割 |
|---|---|
| `js/app.js` | 画面と操作 |
| `js/db.js` | 端末の中の保存（IndexedDB） |
| `js/notes.js` | ノートのデータ・検索・しぼりこみ |
| `js/crypto.js` / `js/vault.js` | 暗号化（AES-GCM / PBKDF2）と鍵の管理・ロック・バックアップ |
| `js/map.js` | マップのジャンル・距離・検索結果の変換 |
| `js/share.js` | 共有ボタン・ブックマークの受け取り |
| `js/images.js` | 画像の縮小・圧縮 |
| `js/cloud.js` / `js/firebase-config.js` | Firebase（ログイン・Firestore・Storage） |
| `js/gdrive.js` | Google ドライブ（Google Identity Services + Drive API v3） |
| `js/sync.js` | 端末とクラウドの同期 |
| `js/voice.js` | 音声入力（Web Speech API・日本語） |
| `js/links.js` | 外部リンク（Android では Firefox で開く intent） |
| `js/gmaps.js` | Google マップ（任意の API キー）と地図エンジンの選択 |
| `js/enex.js` | Evernote（.enex）の読みこみ |
| `sw.js` | オフライン用キャッシュと共有ボタンの受け取り |

アプリ本体のファイルを変えたときは `sw.js` の `VERSION` を上げてください。

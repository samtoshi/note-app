# ノートアプリの設定（Google ログイン・同期・Google ドライブ）

設定しなくても、アプリは **ローカルモード**（この端末の中に保存。暗号化・ロックも使えます）でそのまま動きます。
複数の端末で同じノートを使いたいときに、下の設定をしてください。

設定した値は、アプリの **設定 →「Firebase の設定を貼りつけ」／「Google ドライブの OAuth クライアント ID」** に貼りつけて「設定を保存」を押すと、その端末に保存されます。
（または `js/firebase-config.js` に直接書いてもかまいません。ただしリポジトリは公開なので、端末ごとの貼りつけがおすすめです。）

## 1. Firebase（Google ログイン ＋ プライベートノートの同期）

プライベート（暗号化）のノートと画像は、**端末で暗号化してから** Firebase に保存されます。クラウド側では中身を読めません。

1. [Firebase コンソール](https://console.firebase.google.com/) →「プロジェクトを追加」→ 名前（例：`note-app`）→ 作成
2. プロジェクトのトップ →「ウェブアプリを追加」（</> アイコン）→ ニックネームを入れて登録
   → 表示される `firebaseConfig = { apiKey: ..., authDomain: ..., projectId: ..., storageBucket: ..., messagingSenderId: ..., appId: ... }` を控える
3. **Authentication** →「始める」→「Sign-in method」→ **Google** → 有効にする → サポートメールを選んで保存
4. Authentication →「Settings」→「承認済みドメイン」→ **`samtoshi.github.io`** を追加
5. **Firestore Database** →「データベースの作成」→ 本番モード → ロケーション `asia-northeast1`（東京）
6. Firestore →「ルール」に次を貼りつけて「公開」（自分のログインしたデータだけ読み書きできます）

```
rules_version = '2';
service cloud.firestore {
  match /databases/{database}/documents {
    match /users/{uid}/{document=**} {
      allow read, write: if request.auth != null && request.auth.uid == uid;
    }
  }
}
```

7. **Storage** →「始める」（画像の添付も同期するときに必要。Storage を使わない場合は、暗号化した添付を Firestore に保存します）
   →「ルール」に次を貼りつけて「公開」

```
rules_version = '2';
service firebase.storage {
  match /b/{bucket}/o {
    match /users/{uid}/{allPaths=**} {
      allow read: if request.auth != null && request.auth.uid == uid;
      allow write: if request.auth != null && request.auth.uid == uid
        && request.resource.size < 50 * 1024 * 1024;
    }
  }
}
```


8. アプリの設定画面に `firebaseConfig` を貼りつけて保存 →「Google でログイン」

## 2. Google ドライブ（通常ノートの保存先）

通常（Google ドライブ）のノートは、Google ドライブの **アプリ専用フォルダ「ノートアプリ (note-app)」** に、ノートごとの JSON と画像として保存されます。
アプリが使う権限は `drive.file` だけで、このアプリが作ったファイル以外にはさわりません。

1. [Google Cloud コンソール](https://console.cloud.google.com/) で、Firebase と同じプロジェクト（または新しいプロジェクト）を選ぶ
2. 「API とサービス」→「ライブラリ」→ **Google Drive API** →「有効にする」
3. 「API とサービス」→「OAuth 同意画面」→ ユーザーの種類「外部」→ アプリ名・メールを入れて保存 →「対象」で自分の Google アカウントを **テストユーザー** に追加
4. 「API とサービス」→「認証情報」→「認証情報を作成」→「OAuth クライアント ID」→ 種類「ウェブ アプリケーション」
   - 「承認済みの JavaScript 生成元」に **`https://samtoshi.github.io`** を追加
   - 作成された **クライアント ID**（`xxxxx.apps.googleusercontent.com`）を控える
5. アプリの設定画面にクライアント ID を貼りつけて保存 →「Google ドライブに接続」

## 3. 暗号化の鍵について

- 初期状態では、この端末だけで作った鍵（AES-GCM 256ビット）を使います。鍵は端末の中（IndexedDB）にだけ保存されます。
- 別の端末でプライベートのノートを読むには、**設定 →「鍵をバックアップ」** で書き出した鍵を、もう一方の端末の **「鍵を読みこむ」** で読みこんでください。バックアップ合言葉をつけると、バックアップ自体も暗号化されます。
- 「合言葉を設定する」を選ぶと、合言葉から鍵をつくります（PBKDF2）。合言葉は保存されないので、忘れると復号できません。別の端末では同じ合言葉を入れます。
- ブラウザのデータを消すと、端末の鍵も消えます。バックアップを安全な場所に保管してください。

## 4. スマホの共有ボタン

1. Android の Chrome（または Firefox）で https://samtoshi.github.io/note-app/ を開き、一度表示する（サービスワーカーが登録されます）
2. メニュー →「アプリをインストール」または「ホーム画面に追加」
3. ブラウザやスクリーンショットの共有ボタン →「ノート」を選ぶと、URL や画像を受け取れます

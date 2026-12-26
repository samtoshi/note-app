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

通常（Google ドライブ）のノートは、Google ドライブの **マイドライブ / AppData / note-app** に、ノートごとの JSON と画像として保存されます（「8. Google ドライブの保存先フォルダ」を見てください）。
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

## 5. Google マップを使う（任意）

地図は、何も設定しなければ OpenStreetMap（暗い地図・無料・キー不要）で表示します。Google マップにしたいときだけ、API キーを入れてください。

1. [Google Cloud コンソール](https://console.cloud.google.com/) でプロジェクトを作る（請求先アカウントの設定が必要です）
2. 「API とサービス」→「ライブラリ」で **Maps JavaScript API** と **Places API** を有効にする
3. 「API とサービス」→「認証情報」→「認証情報を作成」→「API キー」
4. 作ったキーの「アプリケーションの制限」を **HTTP リファラー** にして、次を追加する
   - `https://samtoshi.github.io/note-app/*`
   - （手元で試すなら）`http://localhost:8000/*`
5. 「API の制限」で **Maps JavaScript API** と **Places API** だけを許可する
6. アプリの **設定 →「🗺️ 地図」** に API キーを貼りつけて「地図の設定を保存」し、「Googleマップ」を選ぶ

API キーはこの端末の中（localStorage）にだけ保存され、リポジトリには入りません。キーが間違っているときや読みこめないときは、自動で OpenStreetMap の地図に切りかわります。

## 6. Android でリンクを Firefox で開く

**設定 →「🔗 リンクの開き方」** の「AndroidでリンクをFirefoxで開く」は、最初から ON です。Android では、ブックマークや本文の中のウェブのリンクを Firefox で開きます。Firefox が入っていないときは、いつも使っているブラウザで開きます。PC や iPhone では変わりません。「Googleマップでナビ」「Googleマップで開く」は、Google マップアプリで開けるようにそのままにしています。

## 7. Evernote のノートを取りこむ

1. Evernote でノートブックを選び、「エクスポート」→ 形式「ENEX」で保存する
2. アプリの **設定 →「🐘 Evernote（.enex）取り込み」** で保存先（左：通常（Googleドライブ）／右：🔒 プライベート）をえらぶ
3. 「📂 .enex ファイルをえらぶ」でファイルをえらぶ（複数まとめても可）

タイトル・本文（改行・箇条書き・チェックボックス）・タグ・作成日・更新日・画像・元の URL・位置情報を引き継ぎます。位置情報のあるノートは地図にもピンで表示されます。画像以外の添付（PDF など）は取りこみません。

## 8. Google ドライブの保存先フォルダ

通常（Googleドライブ）のノートは、次の場所に保存します。

**マイドライブ / AppData / note-app**

- 「AppData」は、ほかのアプリでも使える共通の親フォルダです。なければ作ります。
- その中の「note-app」に、このアプリのノートと画像を保存します。
- フォルダ名は **設定 →「Google ログインと同期」→「保存先フォルダの名前を変える」** で変えられます。この端末の中（localStorage）にだけ保存されます。
- 以前の保存先（マイドライブ直下の「ノートアプリ (note-app)」や、v4 の「アプリDATA / note-app」）に保存したファイルは、次に同期したときに新しいフォルダへ移します。

## 9. カテゴリー

- ノートには、タグとは別に **カテゴリー** を1つ付けられます。ノート編集画面、レシート・URL・ピン止めの画面で選べます。「＋ 新規カテゴリー…」で新しいカテゴリーも作れます。
- ノート一覧の上にあるカテゴリーの列をタップすると、そのカテゴリーのノートだけを表示します。「未分類」もあります。
- プライベートのノートにしか付いていないカテゴリーは、「プライベート表示」が OFF の間は表示しません。
- Evernote（.enex）の取りこみでは、「カテゴリー分類」を選べます。初期値は **ファイル名をカテゴリーにする** です（Evernote はノートブックごとに1つのファイルで書き出すので、`仕事.enex` なら「仕事」になります）。「カテゴリーを指定する」「未分類のまま」も選べます。Evernote のタグは、そのままタグとして残ります。

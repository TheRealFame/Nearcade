<p align="left">
  <img src="assets/NearcadeTitle.png" width="400">
<h1>Nearcade <a href="https://discord.gg/Yz3NeEBdPQ" target="_blank" title="Join our Discord"><img src="https://img.icons8.com/?size=100&id=M725CLW4L7wE&format=png&color=000000" width="28" height="28" style="vertical-align:middle;"></a></h1>

<a href="https://alternativeto.net/software/nearcade/about/?utm_source=badge&utm_medium=referral" target="_blank">
  <img src="https://alternativeto.net/static/badges/badge-compact-dark.svg"
       alt="Nearcade | AlternativeTo"
       width="171" height="58"
       style="width: 171px; height: 58px;" />
</a>

[英語](README.md)\|[スペイン語](README.es.md)\|[フランス語](README.fr.md)\|[ドイツ語](README.de.md)\|[ポルトガル語](README.pt.md)\|[日本語](README.ja.md)

## スクリーンショット -- ダッシュボード、ビューア ページ、アーケード

<div align="center">
  <img src="assets/screenshots/nearcade-client-home.png" alt="Nearcade Host" width="45%">
  <img src="assets/screenshots/nearcade-host.png" alt="Nearcade Host" width="45%">
  <img src="assets/screenshots/nearcade-viewer.png" alt="Nearcade Viewer" width="45%">
  <img src="assets/screenshots/nearcade-arcade.png" alt="Nearcade Arcade" width="45%">
</div>

## プロジェクトのミッション

Nearcade は、無料の自己ホスト型プラットフォームとして構築されたオープンソース プラットフォームで、インターネットを介して友人とローカルの協力ゲームをプレイできます。**Parsec および Parsec アーケードの代替品**。ピアツーピア WebRTC 接続とネイティブ オペレーティング システムのオーディオと入力ルーティングを使用して、入力遅延を低く抑えます。

主な焦点は、プライベート設定とコミュニティ ロビーです ([ニアケード アーケードを閲覧する](https://nearcade.cutefame.net/arcade)）。ホスト アプリには特別なネットワーク構成は必要ありません。視聴者は、デスクトップまたはモバイル デバイスの標準 Web ブラウザを通じて参加します。モバイル ビューア インターフェイスには、タッチ コントロールと仮想ジョイスティックが含まれています。ユーザーはプレイするために何もダウンロードする必要はありません。

## システム要件

ホスト アプリケーションを実行するには、マシンに特定のソフトウェアをインストールする必要があります。

### 必要なソフトウェア

-   Node.js バージョン 18 以降。
-   コントローラー仮想化ブリッジ用の Python 3。
-   Git を使用してソース コードをダウンロードします。

### Linuxの要件

-   PipeWire がアクティブなオーディオ サーバーである必要があります。このアプリは、PipeWire ノードを直接ターゲットにして、ゲーム オーディオをボイス チャットから分離します。 PulseAudio では動作しません。
-   アプリがネイティブ仮想ゲームパッドを作成できるように、カーネルで uinput モジュールを有効にする必要があります。
-   システムはネイティブ udev ルールを展開して、マウスとキーボードの混同フラグをブロックします。これにより、通常の Steam 入力制限が回避されます。提供されているセットアップ スクリプトがこのステップを処理します。

### Windows の要件

-   Windows でゲームパッドのサポートを有効にするには、ViGEmBus ドライバーを手動でインストールする必要があります。

### バンドルされた依存関係

このアプリは、トンネリング用の Cloudflared および Zrok バイナリをバンドルし、ネイティブに実行します。これらを手動でインストールする必要はありません。ネットワーク ルーティングは外部の Rust VPS Router にシグナリングを依存しますが、メディア ストリーミングは主に超低レイテンシーの WebCodecs パイプラインまたは WebRTC 経由で行われます。

## プラットフォームサポートマトリックス

| 特徴                                   | Linux | 窓                | macOS            |
| ------------------------------------ | ----- | ---------------- | ---------------- |
| プラットフォームストリーミング (WebCodecs / WebRTC) | 満杯    | 満杯               | 満杯               |
| ゲームパッドのサポート                          | 満杯    | 条件付き             | なし               |
| キーボードとマウスの入力                         | 満杯    | 限定               | 満杯               |
| マルチコントローラー                           | 満杯    | 限定               | なし               |
| オーディオの再生                             | 満杯    | 満杯               | 満杯               |
| 安定性レベル                               | 生産    | 実験的 (コミュニティサポート) | 実験的 (コミュニティサポート) |

> **注記：**Nearcade は上で構築およびテストされています**Linux**。 Windows と macOS は実験的でコミュニティによってサポートされているため、これらのプラットフォームのプル リクエストは歓迎されます。

## インストールとドキュメント

端末から対話型インストーラーを実行します。

```bash
curl -fsSL https://raw.githubusercontent.com/TheRealFame/Nearcade/main/nearcade-installer.sh | bash
```

bash を使用せずに Windows コマンド プロンプトを使用している場合は、次を使用します。`curl.exe -fsSL https://raw.githubusercontent.com/TheRealFame/Nearcade/main/nearcade-installer.sh -o %TEMP%\nearcade-installer.cmd && %TEMP%\nearcade-installer.cmd`.

コンパイルされたアプリをリリースから直接取得することも、実行することもできます。`cd bin/setup && sudo ./linux_setup.sh`手動で。

すべての技術的なセットアップ手順、依存関係リスト、API ガイドは専用のドキュメント ディレクトリに保管されています。これにより、メイン ページがきれいに保たれます。これらのファイルは、ホスト ダッシュボードのブック アイコンから、または以下のリンクをクリックして読むことができます。

-   [スタートガイド](src/docs/GETTING_STARTED.md)
-   [ホスト使用マニュアル](src/docs/HOST_USAGE.md)
-   [APIとセットアップガイド](src/docs/API_AND_SETUP.md)
-   [VPSサーバーのセットアップ](src/docs/VPS_SETUP.md)
-   [高度なロジックのドキュメント](src/docs/ADVANCED_LOGIC.md)
-   [ニアケード アーケード情報](src/docs/NEARCADE_ARCADE.md)

## ニアケード アーケード

このプラットフォームには、オプションのパブリック ロビー システムが含まれています。ホストは自分のセッションをアーケード グリッドにリストして、グローバル プレーヤーがローカルの協力ゲームを見つけて参加できるようにすることができます。公共ロビーは次の場所でご覧いただけます。<https://nearcade.cutefame.net>ブラウザから直接アクティブなセッションに参加できます。

## ブラウザのユーザースクリプト (ID の永続性)

デフォルトでは、表示名とチャットの色はサイトごとにのみ保存されます。 ID 永続性ユーザースクリプトは、[OpenRemotePlay](https://github.com/TheRealFame/OpenRemotePlay)リポジトリは、OpenRemotePlay プロトコルを使用するあらゆるプラットフォームのユニバーサル ID マネージャーとして機能します。

このユニバーサル ユーザー スクリプトを次のようにインストールします。[タンパーモンキー](https://www.tampermonkey.net/)または任意のフォークを使用すると、あなたのアイデンティティは、Cloudflare トンネル、zrok、localhost など、すべての Nearcade セッションにわたってシームレスに追跡されます。

[OpenRemotePlay ID の永続化をインストールする](https://github.com/TheRealFame/OpenRemotePlay/raw/main/openremoteplay-identity-persist.user.js)

## オープンリモートプレイ(ORP)プロトコル

Nearcade のピアツーピア接続層は、[リモートプレイを開く](https://github.com/TheRealFame/OpenRemotePlay)、独立して開発されたクライアントとホスト間でリモート プレイの相互運用性を実現する、MIT ライセンスのオープンなプロトコル仕様です。上記の ID 永続性ユーザー スクリプトは、現在すでに ORP プロトコルで実行されています。

より広範な v2 仕様 (サーバーレス シグナリング、定義された 2 秒未満の接続バジェット、強制ホールパンチ再試行層を備えた STUN のみの NAT トラバーサル、静的な共有秘密ではなく PIN の所有を中心に構築された信頼モデル) は現在ドラフトであり、Nearcade 独自の接続コードにはまだ採用されていません。 Nearcade の既存のシグナリング (BitTorrent トラッカー上の Trystero、を参照)[高度なロジックのドキュメント](src/docs/ADVANCED_LOGIC.md)) は、v2 仕様で形式化された 2 つのシグナリング戦略のうちの 1 つです。 Nostr-primary レーシング戦略と v2 の残りの部分はまだこのリポジトリに実装されていません。を参照してください。[ORP仕様](https://github.com/TheRealFame/OpenRemotePlay/blob/main/spec/ORP_SPEC.md)カバーされているものとまだ未解決のものについて。

ORP は、Nearcade の特定の WebCodecs/WebRTC パイプラインに関連付けられていません。どのプロジェクトでも、独自のメディア パイプラインを備えた ORP の接続層とシグナリング層を使用できます。[ORPリポジトリ](https://github.com/TheRealFame/OpenRemotePlay#using-orp-with-your-own-pipeline)プロトコル自体に対するプル リクエストが、現在の仕様でまだ提供されていないものを必要とするパイプラインへの正しいパスである場合を含め、その方法を文書化します。

このプロジェクトでは、コード生成と構造計画に人工知能の大規模言語モデルを使用します。

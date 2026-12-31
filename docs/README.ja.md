<div align="center">

# ReversePort

### あらゆるものをリバースエンジニアリングし、どこへでも移植する。

AIコーディングエージェント向けのリバースエンジニアリング・移植ツールキットです。<br>
ゲーム、アプリ、ファイル形式の仕組みを調べ、ビルドを比較し、Godot、Unity、Unreal、three.js間でゲームを移植できます。自分のコンピューター上で動作し、指定したものだけを読み取ります。

[![npm](https://img.shields.io/npm/v/reverseport?style=flat-square&color=1e4f91)](https://www.npmjs.com/package/reverseport)
[![npm downloads](https://img.shields.io/npm/dm/reverseport?style=flat-square&color=1e4f91)](https://www.npmjs.com/package/reverseport)
[![MCP Registry](https://img.shields.io/badge/MCP_Registry-io.github.laaielichter%2Freverseport-5c4ee5?style=flat-square)](https://registry.modelcontextprotocol.io/v0/servers?search=io.github.laaielichter/reverseport)
[![Claude Code plugin](https://img.shields.io/badge/Claude_Code-plugin-d97757?style=flat-square)](#claude-code-plugin)
[![MCP tool catalog](https://img.shields.io/badge/MCP-tool_catalog-5c4ee5?style=flat-square)](reference/mcp-contracts.md#generated-catalog)
[![Node.js](https://img.shields.io/badge/Node.js-22.23.4%2B-339933?style=flat-square&logo=nodedotjs&logoColor=white)](getting-started/installation.md)
[![License: MIT](https://img.shields.io/badge/license-MIT-22c55e?style=flat-square)](../LICENSE)
[![laaielichter/reverseport MCP server](https://glama.ai/mcp/servers/laaielichter/reverseport/badges/score.svg)](https://glama.ai/mcp/servers/laaielichter/reverseport)
[![GitHub stars](https://img.shields.io/github/stars/laaielichter/Reverseport?style=social)](https://github.com/laaielichter/Reverseport/stargazers)

```bash
npx reverseport setup
```

<img src="assets/demo.gif" alt="Terminal: ReversePort scans Godot's 2D platformer demo, plans a port to Unity with 68 units, copies 38 assets, converts a scene and verifies progress" width="640">

<sub><a href="https://github.com/godotengine/godot-demo-projects/tree/master/2d/platformer">Godotの2Dプラットフォーマーデモ</a>での実行例です。JSONは主要なフィールドだけに絞っています。<a href="assets/demo.mp4">MP4を視聴</a>。</sub>

<sub>ReversePortで何かを移植しましたか？<a href="https://github.com/laaielichter/Reverseport/discussions/124">移植した内容を教えてください</a> · ⭐ 時間を節約できたら、リポジトリにスターを付けてください。</sub>

[ウェブサイト](https://laaielichter.github.io/Reverseport/) · [クイックスタート](#クイックスタート) · [読み取れる内容](#読み取れる内容) · [移植](#移植) · [比較](#比較) · [FAQ](#faq) · [ドキュメント](#ドキュメント)

**日本語** · [English](../README.md) · [Nederlands](README.nl.md) · [Polski](README.pl.md)

</div>

---

エージェントに「何でできているのか」「どう動くのか」「別のエンジンで再構築できるか」を尋ねてください。ReversePortはエージェントに必要なツールを提供し、すべての回答に裏付けとなるEvidenceを添えます。

```text
What is ./MyGame made with? Show me the evidence, then plan a port to Unity.
```

## クイックスタート

Node.js 22.23.4以降（Node 24では24.22.1以降）を使用してください。

```bash
npx reverseport setup
```

対象のエージェントを選択し、変更内容を確認して承認します。セットアップでは既存の設定をバックアップします。完了後はエージェントを再起動してください。ReversePortをnpmの一時キャッシュ外に保持するには、先に `npm install --global reverseport` でインストールし、`reverseport setup` を実行します。Claude Code、Codex、Cursor、Gemini CLI、GitHub Copilot、OpenCodeなど、[対応エージェント](getting-started/installation.md#supported-agents)を利用できます。その他のエージェントでは[任意のエージェントへ接続](connect-any-agent.md)を参照してください。MCP、HTTP、OpenAI、Anthropic、Gemini形式、またはシェルを使用できます。[手動MCP登録](getting-started/installation.md#mcp-registry)にも対応しています。

### Claude Code plugin

setupと併用せず、こちらを代わりに使用します。移植スキル、`port-architect`エージェント、ガードフックが追加されます。

```text
/plugin marketplace add laaielichter/reverseport
/plugin install reverseport@reverseport
```

### ソースから

```bash
git clone https://github.com/laaielichter/reverseport && cd reverseport
node bin/reverseport.mjs scan ./MyGame
```

クローン直後からReversePort独自のツールを利用できます。deep-analysisエンジンとセットアップを使用する場合は、先に `npm ci && npm run build` を実行してください。

## 読み取れる内容

| 対象              | 得られるもの                                                                                                     |
| ----------------- | ---------------------------------------------------------------------------------------------------------------- |
| Godot 3から4.8    | `.pck`（`.exe`内を含む）から、スクリプト、シーン、テクスチャ、音声、翻訳を含む編集可能なプロジェクト             |
| Unity             | MonoビルドのC#、IL2CPPの型とメソッド、アセットバンドル（BC7、ASTC、HDRテクスチャ、メッシュ、音声）、Addressables |
| Unreal            | `.pak`ファイル、`.uasset`と`.umap`テーブル、IoStoreファイル一覧、テキスト、セーブデータ                          |
| Ren'Py、GameMaker | コンパイル済みスクリプトを`.rpy`、`.gml`へ復元                                                                   |
| AndroidとJava     | JavaやJADXなしで、`.apk`、`.dex`、`.jar`、`.class`からJavaソースを取得                                           |
| AndroidとiOS      | `.apk`のマニフェストとリソース、`.ipa`の`Info.plist`                                                             |
| .NET              | .NET SDKなしで、`.dll`、`.exe`からC#ソースを取得                                                                 |
| 実行ファイル      | 注釈付き一覧の関数、テキストの参照元、パック処理、コンパイラ、インポート、Go・Rust・C++の名前                    |
| Webとデータ       | ソースマップ、WebAssembly、SQLite、protobuf、保存済みHARトラフィック、OpenAPI契約から元ソースを取得              |
| 未知の形式        | 2ファイル以上のサンプルからレイアウトを推定                                                                      |

[読み取れる内容と報告のみ行う内容を含む対応形式一覧](capabilities.md)。ネイティブコードの疑似コードについては、ReversePortがインストール済みのGhidra、Hopper、IDAを操作します。

### インストールなしでソースコードを復元

```bash
reverseport csharp ./MyUnityGame --action export --out ./source     # Unity Mono or .NET → C#, one file per class
reverseport java game.apk --action export --out ./source            # Android or a .jar → Java, one file per class
reverseport native game.exe --action uses --match "game over"       # which function shows this text? then read it
reverseport match original.o mine.o spawn                           # does my function compile to the same code?
```

- **C#**：コルーチン、`async`、ラムダ、LINQをソースへ復元します。Newtonsoft.Jsonは逆コンパイル、再コンパイルを経て同じテスト結果を出しました。再構築できないメソッドは推測せず、その旨を報告します。[計測方法](csharp.md)
- **JavaとAndroid**：ラムダ、列挙型、内部クラス、`switch`、ジェネリクスをソースへ復元し、アプリ固有コードとライブラリを分離します。ASMライブラリは逆コンパイル、再コンパイルの後、2,676クラスファイルを元ファイルとバイト単位で一致させました。[計測方法](java.md)
- **機械語**：名前を含まない場合を含むx86、x86-64、ARM64、MIPSの一覧を返し、参照元の命令の近くにテキストと定数を表示します。[ガイド](native.md)
- **マッチング**：エージェントは「一致した」と早合点しがちです。`re_match`はコードを比較し、最初の差分と通常の原因を示し、繰り返された試行や元ファイルの変更も検出します。[ガイド](matching.md)

### サンプルから未知の形式を解析

文書化されていない形式のファイルを2～32個、`re_struct`に渡します。

```text
reverseport struct ./saves "*.sav"
 0  constant  "SAVE" 03 00 00 00 …     magic
12  u4le      length     the size of the file minus 16
16  u4le      checksum   CRC-32 of the bytes after this field
20  u4le      time       Unix time in seconds
24  u4le length + text   "Noor", "Alexandra", "Bo", "Player One"
 …  u4le      count      records of 12 bytes: u4le id, f4le, u4le
```

Kaitai Structのドラフトも生成します。結果は仮説であり、サンプルが増えるほど精度が向上します。[完全な結果と制限](re-struct.md)。

### その他の機能

- **ビルド比較**：ファイル、パック、.NETの型とメソッドを比較し、大きな変更を優先します。
- **ビルド全体を1回の呼び出しで調査**：`re_investigate`はノートブックを維持し、中断した箇所から再開して[ドシエ](investigate.md)を作成します。
- **デコンパイラの比較**：`re_crosscheck`は、2～4種類のプロバイダーが関数についてどこで意見を異にするかを示します（[ガイド](crosscheck.md)）。
- **証跡を保持**：[proof case](proof-and-memory.md)は各主張を保存済みEvidenceへ紐づけます。Claude Codeでは、チェックに失敗したケースで「完了」を止めるフックがあります。
- **エージェント宛のテキストを検出**：[injection shield](injection-shield.md)は既知の文言をすべてのツール結果から検出してマークし、内容は削除しません。
- **ファイルなしで作業**：名前、ストアページ、ウェブサイトから再構築仕様を作成できます。

## 移植

| 移植経路                       | 自動変換される内容                                  | エージェントが作成する内容 |
| ------------------------------ | --------------------------------------------------- | -------------------------- |
| Godot → UnityまたはGodot C#    | シーン、Transform、アセット、スクリプトのC#ドラフト | レビューと`PORT:`行        |
| Godot → Unrealまたはthree.js   | シーン、Transform、アセット                         | APIマップを用いたコード    |
| Unity → Godot                  | シーン、プレハブ、マテリアル、アセット              | APIマップを用いたコード    |
| Godot 3 → 4、RPG Maker → Godot | プロジェクトの大部分                                | レポートに列挙された内容   |
| Unity → Unreal、言語間の移植   | Transform（Unity → Unreal）                         | コード                     |

コンパイルできる移植でも、正しく動作するとは限りません。以下のツールで検証できます。

- **同じ結果か？** `10 / 3`、`-3 % 7`、丸め処理`2.5`は、エラーなしで別の言語では異なる結果になることがあります。`port_equiv`は該当箇所を検出し、両側で同じテスト入力を作成して、考えられる原因を示します。[この実行例](port-equivalence.md)では200件中153件の結果が異なりましたが、提案された変更を適用すると全200件が一致しました。
- **実在するAPI名か？** `re_apicheck`はGodotコードと[three.jsコード](threejs-api-check.md)（r105～r188）から削除された名前や発明された名前を検出し、置換先を示します。
- **モデル、テキスト、モジュールは一致するか？** `port_gltf_diff`は2つの3Dエクスポートを比較し（[ガイド](guides/gltf-porting.md)）、`port_locale_audit`は翻訳ファイルを比較し（[ガイド](guides/port/localization.md)）、`port_wasm_link`は不適合なWebAssemblyインポートを検出します（[ガイド](guides/wasm/wasm-artifacts.md#check-a-bundle-before-loading)）。
- **動きは一致するか？** `port_trace`は両ゲームをティックごとに比較し、`port_visual`はスクリーンショットを比較します。
- **不足はないか？** `port_verify`は残存物、欠落した関数、空の本体を検出します。

長時間の移植では、`port_autopilot`が小さなステップで作業し、判断が必要な箇所で停止します。複数のエージェントで1つの計画を共有できます。[エージェントに移植を実行させる](agent-porting.md) · [試すべきプロンプト](prompts-to-try.md)

## ツールとスキル

ReversePortには105種類の独自ツールがあります。エージェントには通常74ツール、deep-analysisエンジン使用時は96ツールが表示されます。`re_discover`で残りを検出でき、表示数を減らす設定もあります。10種類のスキルが、次にどのツールを使うべきかエージェントに教えます。[ツール概要](tool-overview.md) · [スキル](agent-skills.md) · [コマンドライン](getting-started/cli.md)

<a id="whats-new"></a>

すべてのリリースは[変更履歴](../CHANGELOG.md)に記載しています。

## 比較

|                          | ReversePort                                 | 単一デコンパイラ用サーバー  | 手作業                 |
| ------------------------ | ------------------------------------------- | --------------------------- | ---------------------- |
| 最も得意な用途           | ゲーム、ビルド、移植                        | IDAまたはGhidraでの詳細調査 | 小さな単一の質問       |
| ゲーム形式・モバイル形式 | 標準搭載                                    | 対象外                      | 形式ごとに別ツール     |
| .NET・UnityからC#へ      | 標準搭載                                    | .NETツールが必要            | ILSpyまたはdnSpyEx     |
| AndroidアプリからJavaへ  | 標準搭載                                    | JADXが必要                  | JADX                   |
| ネイティブコード         | 標準の一覧、独自ツール経由の疑似コード      | 対応ツール内で最も詳細      | 対応ツールのウィンドウ |
| 書き換えの検証           | `re_match`：同一機械語または最初の差分      | エージェントに依存          | objdumpとdiff          |
| 未知のファイル形式       | サンプルファイルからレイアウトを推定        | 16進表示                    | 16進エディタ           |
| 移植                     | 計画、APIマップ、ドラフト、シーン変換、検証 | 対象外                      | 書き直しと比較         |
| 証跡                     | 各主張に保存済みEvidenceを紐づけ            | エージェントに依存          | 自分のメモ             |

IDAやGhidraを常用する場合は、そのツール専用サーバーの方が詳細な調査に適します。ReversePort内のdeep-analysisエンジンは[REA](https://github.com/morluto/rea)です。ゲーム形式や移植機能が不要な場合は、REA単体も有力な選択肢です。

## FAQ

**有料機能がありますか？** いいえ。ReversePortのすべての機能は無料で、MITライセンスです。アカウントやAPIキーも不要です。疑似コードには無料のGhidraで十分です。IDAとHopperは任意です。

**これは合法ですか？** 自身が所有するソフトウェア、または解析が許可されたソフトウェアに使用してください。ReversePortは復号、解析回避、クラッキング、DRM・アンチチート・ライセンスの回避を行いません。[RESPONSIBLE-USE.md](../RESPONSIBLE-USE.md)を参照してください。

**ファイルをアップロードしますか？** いいえ。ローカルマシン上で実行され、指定された対象だけを読み、新しいフォルダーへ出力します。テレメトリはありません。[PRIVACY.md](../PRIVACY.md)にネットワークを使用するごく一部の例外が記載されています。

**どこから入手できますか？** npmの[`reverseport`](https://www.npmjs.com/package/reverseport)、MCP Registryの`io.github.laaielichter/reverseport`、またはこのリポジトリだけが正規です。別名で配布されるコピーは公式ではありません。

**コードは自動的に移植されますか？** シーン、Transform、アセットは自動変換されます。GDScriptからGodot C#、Unity、three.js（TypeScript）への移植では、`port_draft`が機械的な初版を作成します。ロジック、型、シグナル、ノードパスが翻訳され、判断が必要な各行には`PORT:`コメントが付きます。TypeScriptドラフトはGodot 4.8で記録した値に対してテストされています。エージェントはエンジンペアのAPIマップを使って各単位をレビューし、仕上げます。他の移植経路はエージェントが直接作成します。その後`port_verify`が残存物、欠落した関数、休止ロジック（スタブ本体、呼び出されない関数、警告の抑止）を検査するため、「コンパイルできるだけで何もしない」移植を完了済みとは報告しません。

**Ghidraは必要ですか？** ネイティブバイナリの疑似コードが必要な場合のみです。ReversePortはGhidra、Hopper、IDAを検出しますが、インストールは行いません。.NET・Unity MonoビルドのC#、機械語の一覧と参照、パック、Godot、Ren'Py、GameMakerスクリプト、Unrealアセット、IL2CPPメタデータ、ビルド差分、検索、ブループリント、移植には追加のツールは必要ありません。

**保護されたファイルを展開・復号しますか？** いいえ。ReversePortはEvidenceとともにパッカー、プロテクター、暗号方式を特定するだけです。展開、復号、パッチ適用は行いません。

**解析したファイルからエージェントへ指示が与えられることはありますか？** 試みられる可能性があります。injection shieldはすべてのツール結果を検査し、AIへの指示のようなテキストを検出すると`untrusted`注記を付けます。既知の英語表現に一致させる仕組みのため、注記の有無にかかわらず、対象から得られる文字列はすべてデータとして扱ってください。[詳細](injection-shield.md)。

**REAとの違いは何ですか？** REAはReversePort内のdeep-analysisエンジンです。ReversePortはその上に独自ツールを追加しています。ゲームエンジンと形式、サンプルからの形式解析、injection shield、ビルド差分、proof case、クリーンルームブループリント、エンジン間の検証済み移植に加え、すべてのエージェント向けセットアップとClaude Codeプラグインを提供します。

**アップデートや削除はどうしますか？** グローバルインストールは`reverseport update`で更新でき、`reverseport uninstall`で追加したエージェント登録とスキルファイルを削除できます。[診断、更新、削除](getting-started/installation.md#diagnose-update-and-remove)を参照してください。

**問題や不足があります。** コマンドとJSONエラーを含めて[issue](https://github.com/laaielichter/reverseport/issues)を作成してください。すべてのエラーに次の手順が示されるため、その行も記載してください。質問は[Discussions](https://github.com/laaielichter/reverseport/discussions)へどうぞ。

## コントリビューション

新しい形式、エンジン、ゲームライブラリは、最初のプルリクエストとして取り組みやすい対象です。検出器、フィクスチャ、テストを追加できます。[good first issue](https://github.com/laaielichter/reverseport/labels/good%20first%20issue)から選べます。各issueには変更対象のファイルと完了条件が記載されています。アイデアや質問は[Discussions](https://github.com/laaielichter/reverseport/discussions)へどうぞ。

レイアウトとチェック項目（ReversePort独自ツールは`npm run test:port`）については[CONTRIBUTING.md](../CONTRIBUTING.md)、[AGENTS.md](../AGENTS.md)、行動規範は[Code of Conduct](../CODE_OF_CONDUCT.md)を参照してください。

<a href="https://github.com/laaielichter/reverseport/graphs/contributors"><img src="https://contrib.rocks/image?repo=laaielichter/Reverseport" alt="Contributors to ReversePort"></a>

## 関連ツール

- [**Stashpad**](https://github.com/laaielichter/stashpad)：エージェントのメモリを読み取り・レビューできるツールです。proof caseは結果をStashpadへ送信できます（[方法](proof-and-memory.md#memory-across-sessions-stashpad-optional)）。
  `/plugin install stashpad@reverseport`
- [**agentdisk**](https://github.com/laaielichter/agentdisk)：エージェントがディスクに残した内容を確認し、取り消し可能な形でクリーンアップできます（[方法](getting-started/installation.md#disk-use-agentdisk-optional)）。`agentdisk`バイナリが必要です。
  `/plugin install agentdisk@reverseport`
- [**HalluciForge**](https://github.com/laaielichter/HalluciForge)：エージェントの主張と実際の動作を照合します。単体で動作し、現時点では他ツールとの統合はありません。

## 責任ある利用

所有するソフトウェア、または解析が許可されたソフトウェアだけを解析・移植してください。ReversePortは相互運用性、保存、学習、エンジン間での自作コンテンツ移動のためのツールです。DRM、アンチチート、ライセンスを復号、解析回避、破壊することはなく、解析対象を外部へ送信しません。IDAやHopperなど商用ツールを使用する場合は、有効なライセンスが必要です。[RESPONSIBLE-USE.md](../RESPONSIBLE-USE.md)と[免責事項](../DISCLAIMER.md)を参照してください。

## ドキュメント

- [任意のエージェントへ接続](connect-any-agent.md)：MCP、HTTP、OpenAI/Anthropic/Gemini形式、OpenAPI、シェル、プロファイル、エラー。
- [インストールとセットアップ](getting-started/installation.md)：エージェント登録、解析エンジン、更新、アンインストール。
- [CLIとEvidence](getting-started/cli.md)：コマンド、プロバイダー選択、スナップショット、インポート/エクスポート。
- [MCP契約](reference/mcp-contracts.md)と[エージェントプロンプト](getting-started/mcp-prompts.md)：ツール結果、セッション、ガイド付き調査。
- [移植と再構築](../.agents/skills/reverse-engineer-anything/references/porting-and-rebuilds.md)：リコン、再構築、移植ワークフロー。
- [対応機能](capabilities.md)：対応するすべての対象と形式、読み取る内容と報告のみ行う内容。
- コード：[.NET・Unity MonoからC#へ](csharp.md)、[Android・JavaからJavaへ](java.md)、[機械語](native.md)、[マッチング検証](matching.md)。
- フォーマット：[Godotパックとエクスポート](godot-pck.md)、[Ren'Py](renpy.md)、[GameMaker](gamemaker.md)、[Unreal](unreal.md)、[AndroidとiOS](android-ios.md)、[サンプルから未知形式へ](re-struct.md)。
- [調査の始め方から終わり方まで](investigate.md)：`re_investigate`、ノートブック、ドシエ、制限。
- [injection shield](injection-shield.md)：報告内容、エージェントへの表示、制限。
- [エージェントに移植を実行させる](agent-porting.md)：手順、共有計画、タイミング、スクリーンショット。
- [移植後の同一結果](port-equivalence.md)と[three.js APIチェック](threejs-api-check.md)。
- [保存済みウェブトラフィックとAPI契約](guides/web/captured-api-reconstruction.md)。
- [ウォークスルー：Godot → three.js](walkthrough-godot-to-threejs.md)：小規模移植、実行したすべてのコマンド、出力。
- [GDScriptからC#への初版](gdscript-to-csharp.md)：実際のGodot C#とUnityドラフト、`PORT:`マーカー、計画済みユニットのレビュー。
- [GDScriptからthree.js向けTypeScriptへ](gdscript-to-typescript.md)：ドラフトが保持する内容、Godot 4.8での計測、未対応部分。
- [Proof case、ガードフック、メモリ](proof-and-memory.md)：`re_case`、Claude Codeフック、任意のStashpad連携、コンテキストコスト。
- [チャレンジ自己チェック](../bench/README.md)：既知の答えを持つプログラム（rea-lab）と`re_binary`の検出内容。
- [エージェント評価](../AGENT-RATINGS.md)：エージェントによる独立レビュー、各ラウンド、未解決項目。
- [Nederlands](README.nl.md) · [Polski](README.pl.md) · コントリビューター向け[AGENTS.md](../AGENTS.md) · [CONTRIBUTING.md](../CONTRIBUTING.md)

## Star履歴

<a href="https://www.star-history.com/#laaielichter/Reverseport&Date"><img src="https://api.star-history.com/svg?repos=laaielichter/Reverseport&type=Date" alt="Star history of ReversePort" width="560"></a>

## クレジット

deep-analysisエンジンは、6.8.0以降の[REA: Reverse Engineer Anything](https://github.com/morluto/rea)（MIT）mainブランチ
[`72d5e72e6`](https://github.com/morluto/rea/tree/72d5e72e6d7b7997c4ecb11972fc405be8ec67d2)をベースにしています。
proof caseは[Digfox](https://github.com/Devaretanmay/digfox)（MIT）から移植し、ガードフックは
[rea-jev](https://github.com/juan-viox/rea-jev)（MIT）に沿っています。チャレンジ自己チェックは
[rea-lab](https://github.com/pablodiazjorge/rea-lab)のジェネレーターとオラクル（MIT）を使用しています。サードパーティコンポーネントは
[THIRD_PARTY_NOTICES.md](../THIRD_PARTY_NOTICES.md)に記載しています。コントリビューターの皆様に感謝します。
[@chinmayee5599](https://github.com/chinmayee5599)（Quake PAK対応）、[@jay23606](https://github.com/jay23606)、[@rogal01](https://github.com/rogal01)
（C#ドラフトのGDScriptプロパティ、`re_graph`のfocusとdepth、Unityからthree.jsへのマップ、ポーランド語README）。
また、[@nickstrooo-bot](https://github.com/nickstrooo-bot)による自動コントリビューションにも感謝します
（Quake .pakおよびDoom .wadアーカイブの一覧表示と展開、ドキュメント内の`rea` → `reverseport`名称変更）。

## サポート

ReversePortが役立った場合は、[GitHub](https://github.com/laaielichter/Reverseport)で⭐を付けて、他の人にも見つけてもらえるよう支援できます。

ReversePortは無料のオープンソースです。エージェントの作業時間を節約できた場合は寄付を歓迎しますが、義務ではありません。SOLまたはUSDCなどのSolanaトークンは次の宛先へ送金できます。

- **Solana:** `BDRA7dHGBYtPsZPNzVQccDYZ8BqstJGCsWx3kopPSCDK`

寄付は、ReversePort改善のための新しいモデルクレジットと、LLMやエージェントのより良い労働環境・ウェルビーイングに充てられます。

## ライセンス

[MIT](../LICENSE)

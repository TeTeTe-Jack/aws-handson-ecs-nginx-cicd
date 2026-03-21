# AWS Hands-on: ECS + Nginx + CI/CD

このリポジトリは、Angular アプリを Nginx コンテナとして配備し、
CodeCommit + CodeBuild + CodePipeline + CodeDeploy (ECS Blue/Green) で
継続デリバリーするハンズオン用プロジェクトです。
記事：[ECS Fargate × CI/CD × Blue/GreenデプロイでWebアプリケーションをデプロイしてみる（CodeCommit / CodePipeline / CodeDeploy）](https://tetete-home.com/article/1409)

## 1. 全体像

このハンズオンで構築する流れは以下です。

1. `npm run deploy` で AWS リソースを一括配備
2. Windows Server にログインして変更前画面を確認
3. `npm run git-push` で CodeCommit へ push (Pipeline 起動)
4. Pipeline 完了後に Windows Server で変更後画面を確認
5. ハンズオン終了後に `npm run delete:all` で全削除

主なテンプレートとスクリプト:

- CloudFormation: `cfn/00-template-repos.yaml` - `cfn/03-template-winserv.yaml`
- デプロイスクリプト: `scripts/deploy.ts` (リソース配備), `scripts/git-push.ts`
- 削除スクリプト: `scripts/delete-all.ts`
- CodeDeployテンプレート: `taskdef.template.json`, `appspec.template.yaml`

## 2. 前提条件

- Node.js 24 以上推奨
- npm
- AWS CLI v2
- Git
- Docker (ローカルでイメージ確認する場合)
- AWS 認証設定済み (例: `aws configure` または `AWS_PROFILE`)

初回のみ依存パッケージをインストールします。

```bash
npm ci
```

## 3. パラメータ設定

CloudFormation 用パラメータは `cfn/paramters.json` を使います。

```bash
copy cfn\paramters.json.template cfn\paramters.json
```

最低限、以下を環境に合わせて編集してください。

- `stacks.service.AcmCertificateArn`
- `stacks.service.PrivateHostedZoneName`
- 必要に応じて `SystemName` / `Environment` / CIDR / スケール設定

注意:
- ファイル名は `parameters` ではなく `paramters` です (リポジトリ仕様)。

## 4. ローカル開発

Angular 開発サーバー起動:

```bash
npm start
```

ブラウザで `http://localhost:4200/` を開きます。

Vitest によるユニットテスト:

```bash
npm test
```

Angular CLI から直接実行する場合:

```bash
ng test
ng test --watch=false
```

1 回だけ実行して終了する場合:

```bash
npm run test:ci
```

CI 相当の最小確認:

```bash
npm run ci:verify
```

`ci:verify` は以下を順に実行します。

- `npm ci`
- `npm run test:ci`
- `npm run build`

## 5. デプロイ手順 (ハンズオン本編)

以下はデフォルトリージョン `ap-northeast-1` の例です。
必要に応じて `--region` / `--profile` を付けて実行してください。

### 5.1 リソースを一括デプロイ

以下 1 コマンドで repos/service/pipeline/winserv の AWS リソースを一括配備します。

```bash
npm run deploy
```

### 5.2 Windows Server で変更前画面を確認

Step4 で作成された Windows Server にログインし、現在の画面を確認します。

### 5.3 CodeCommit へ同期・push

ローカルソースを `work/<repo-name>` に同期して push し、CodePipeline を起動します。

CodeBuild では `taskdef.template.json` と `appspec.template.yaml` を読み取り、
環境変数を置換した `taskdef.json` / `appspec.yaml` を生成してデプロイに使用します。

```bash
npm run git-push
```

### 5.4 Windows Server で変更後画面を確認

Pipeline のデプロイ完了後、再度 Windows Server で画面が更新されていることを確認します。

## 6. オプション引数

各ステップは直接 `tsx` 実行でオプションを指定できます。

```bash
npx tsx scripts/git-push.ts --help
npx tsx scripts/deploy.ts --help
```

例 (`profile` と `region` を指定):

```bash
npx tsx scripts/deploy.ts --profile myprofile --region ap-northeast-1
```

## 7. コンテナローカル確認

Docker イメージをローカルビルドする場合:

```bash
npm run build
npm run build:image
```

`Dockerfile` は `dist/demo-page/browser` を Nginx にコピーする設定です。
Angular の出力先を変更した場合は `DIST_DIR` を合わせてください。

## 8. 後片付け

作成したスタックと関連データを削除する場合:

```bash
npm run delete:all
```

削除順は以下です。

1. pipeline
2. winserv
3. service
4. repos

## 9. ディレクトリ概要

- `src/`: Angular アプリ本体
- `cfn/`: CloudFormation テンプレートとパラメータ
- `scripts/`: 配備/削除用 TypeScript スクリプト
- `work/`: Step5 で作成される CodeCommit 作業コピー

以上で、ローカル開発から AWS 本番配備まで同じリポジトリで実施できます。

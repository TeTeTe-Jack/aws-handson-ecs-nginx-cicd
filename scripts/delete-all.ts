/**
 * scripts/delete-all.ts
 *
 * 配備済みリソースを削除するユーティリティ。
 * スタック削除前に、削除の妨げになるデータを事前に空にしてから
 * 依存順で CloudFormation スタックを削除する。
 *
 * 削除順:
 *   1. pipeline
 *   2. winserv
 *   3. service
 *   4. repos
 */

import { parseArgs } from 'node:util';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  commandExists,
  printInfo,
  printOk,
  printStep,
  printWarn,
} from './lib/utils.js';
import {
  deleteStack,
  emptyEcrRepository,
  emptyS3Bucket,
  getCallerIdentity,
  listStackResourcePhysicalIds,
  stackExists,
  waitForStackDelete,
} from './lib/aws.js';

const __filename = fileURLToPath(import.meta.url);
const PROJECT_ROOT = join(dirname(__filename), '..');

type ParamMap = Record<string, string>;
interface CfnParametersFile {
  stacks: {
    repos: ParamMap;
    service: ParamMap;
    pipeline: ParamMap;
    winserv: ParamMap;
  };
}

function loadParameterFile(paramFilePath: string): CfnParametersFile {
  const abs = join(PROJECT_ROOT, paramFilePath);
  const raw = readFileSync(abs, 'utf-8');
  const parsed = JSON.parse(raw) as CfnParametersFile;

  if (!parsed?.stacks?.repos || !parsed?.stacks?.service || !parsed?.stacks?.pipeline || !parsed?.stacks?.winserv) {
    throw new Error(`パラメータファイルが不正です: ${paramFilePath}`);
  }
  return parsed;
}

function requireParam(params: ParamMap, key: string): string {
  const value = params[key];
  if (!value || `${value}`.trim() === '') {
    throw new Error(`パラメータ '${key}' が未設定です (cfn/paramters.json)`);
  }
  return value;
}

function printUsage(): void {
  console.log(`
使い方:
  npx tsx scripts/delete-all.ts [options]

オプション:
  --param-file <path>          CFN パラメータJSON (default: cfn/paramters.json)
  --region <region>            AWS リージョン (default: ap-northeast-1)
  --profile <name>             AWS CLI プロファイル
  -h, --help                   ヘルプ表示
`);
}

const { values } = parseArgs({
  args: process.argv.slice(2),
  options: {
    'param-file': { type: 'string', default: 'cfn/paramters.json' },
    region: { type: 'string', default: 'ap-northeast-1' },
    profile: { type: 'string', default: '' },
    help: { type: 'boolean', short: 'h', default: false },
  },
  strict: true,
  allowPositionals: false,
});

if (values.help) {
  printUsage();
  process.exit(0);
}

const region = values.region!;
const paramFile = values['param-file']!;
const cfn = loadParameterFile(paramFile);
const reposParams = cfn.stacks.repos;
const serviceParams = cfn.stacks.service;
const pipelineParams = cfn.stacks.pipeline;
const winservParams = cfn.stacks.winserv;

const systemName = requireParam(reposParams, 'SystemName');
const environment = requireParam(reposParams, 'Environment');

process.env.AWS_DEFAULT_REGION = region;
if (values.profile) process.env.AWS_PROFILE = values.profile;
process.env.AWS_CLI_FILE_ENCODING = 'UTF-8';
process.env.AWS_CLI_OUTPUT_ENCODING = 'UTF-8';
process.env.PYTHONUTF8 = '1';

printStep(0, '前提条件の確認');
for (const cmd of ['aws'] as const) {
  if (!commandExists(cmd)) {
    console.error(`エラー: '${cmd}' がインストールされていないか PATH にありません。`);
    process.exit(1);
  }
  printOk(`${cmd} : 確認済み`);
}

const { accountId, arn } = getCallerIdentity();
printOk(`AWS Account : ${accountId} / Region : ${region}`);
printOk(`IAM ARN     : ${arn}`);
printOk(`Param File  : ${paramFile}`);

if ((serviceParams.SystemName && serviceParams.SystemName !== systemName) || (serviceParams.Environment && serviceParams.Environment !== environment)) {
  throw new Error('service スタックの SystemName / Environment が repos と一致していません。');
}
if ((pipelineParams.SystemName && pipelineParams.SystemName !== systemName) || (pipelineParams.Environment && pipelineParams.Environment !== environment)) {
  throw new Error('pipeline スタックの SystemName / Environment が repos と一致していません。');
}
if ((winservParams.SystemName && winservParams.SystemName !== systemName) || (winservParams.Environment && winservParams.Environment !== environment)) {
  throw new Error('winserv スタックの SystemName / Environment が repos と一致していません。');
}

const stackNames = {
  pipeline: `${systemName}-${environment}-pipeline`,
  winserv: `${systemName}-${environment}-winserv`,
  service: `${systemName}-${environment}-service`,
  repos: `${systemName}-${environment}-repos`,
};

printStep(1, '削除前のデータクリーンアップ');

if (stackExists(stackNames.pipeline)) {
  const artifactBuckets = listStackResourcePhysicalIds(stackNames.pipeline, 'AWS::S3::Bucket');
  if (artifactBuckets.length === 0) {
    printInfo('pipeline スタック管理下の S3 バケットはありません');
  } else {
    for (const bucketName of artifactBuckets) {
      printInfo(`S3 バケットを空にします: ${bucketName}`);
      emptyS3Bucket(bucketName);
      printOk(`S3 バケットを空にしました: ${bucketName}`);
    }
  }
} else {
  printInfo(`stack 未存在のため S3 クリーンアップをスキップ: ${stackNames.pipeline}`);
}

if (stackExists(stackNames.repos)) {
  const ecrRepos = listStackResourcePhysicalIds(stackNames.repos, 'AWS::ECR::Repository');
  if (ecrRepos.length === 0) {
    printInfo('repos スタック管理下の ECR リポジトリはありません');
  } else {
    for (const repositoryName of ecrRepos) {
      printInfo(`ECR リポジトリを空にします: ${repositoryName}`);
      emptyEcrRepository(repositoryName);
      printOk(`ECR リポジトリを空にしました: ${repositoryName}`);
    }
  }
} else {
  printInfo(`stack 未存在のため ECR クリーンアップをスキップ: ${stackNames.repos}`);
}

printStep(2, 'CloudFormation スタックの削除');

for (const stackName of [stackNames.pipeline, stackNames.winserv, stackNames.service, stackNames.repos]) {
  if (!stackExists(stackName)) {
    printWarn(`stack が存在しないためスキップ: ${stackName}`);
    continue;
  }

  printInfo(`削除開始: ${stackName}`);
  deleteStack(stackName);
  waitForStackDelete(stackName);
  printOk(`削除完了: ${stackName}`);
}

console.log(`
============================================================
  完了: 配備済みリソースの削除
============================================================
  Deleted stacks:
    - ${stackNames.pipeline}
    - ${stackNames.winserv}
    - ${stackNames.service}
    - ${stackNames.repos}
`);

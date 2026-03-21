/**
 * scripts/deploy.ts
 *
 * Step1 -> Step4 を 1 ファイルに集約した統合デプロイスクリプト。
 * Step5 (CodeCommit push) は npm run git-push で明示実行する。
 */

import { parseArgs } from 'node:util';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  commandExists,
  exec,
  printInfo,
  printOk,
  printStep,
} from './lib/utils.js';
import {
  deployStack,
  getCallerIdentity,
  getStackOutput,
  getStackParameter,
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

function isPlaceholderImageUri(value: string | undefined): boolean {
  if (!value) return true;
  return value.includes('REPLACED_BY_PIPELINE_PARAMETER_OVERRIDES') || value.includes('REPLACE_');
}

function ensureResolvedResourceId(value: string, key: string): string {
  if (value.startsWith('REPLACE_')) {
    throw new Error(`パラメータ '${key}' がプレースホルダーのままです。cfn/paramters.json を更新してください。`);
  }
  return value;
}

function resolveWinservNetworkParam(value: string | undefined, serviceStackName: string, outputKey: string): string {
  if (!value || `${value}`.trim() === '' || value.startsWith('REPLACE_')) {
    const resolved = getStackOutput(serviceStackName, outputKey);
    printInfo(`${outputKey} を service スタック出力から解決: ${resolved}`);
    return resolved;
  }

  return ensureResolvedResourceId(value, outputKey);
}

function resolveLatestWindows2025AmiId(configuredAmiId?: string): string {
  if (configuredAmiId && `${configuredAmiId}`.trim() !== '' && !configuredAmiId.startsWith('REPLACE_')) {
    return configuredAmiId;
  }

  const amiId = exec('aws', [
    'ec2',
    'describe-images',
    '--owners', 'amazon',
    '--filters',
    'Name=name,Values=Windows_Server-2025-English-Full-Base*',
    'Name=state,Values=available',
    '--query',
    'sort_by(Images,&CreationDate)[-1].ImageId',
    '--output',
    'text',
  ]);

  if (!amiId || amiId === 'None') {
    throw new Error('Windows Server 2025 の最新 AMI ID を取得できませんでした。AmiId を cfn/paramters.json に明示してください。');
  }

  printInfo(`最新 Windows 2025 AMI を解決: ${amiId}`);
  return amiId;
}

function printUsage(): void {
  console.log(`
使い方:
  npx tsx scripts/deploy.ts [options]

オプション:
  --param-file <path>    CFN パラメータJSON (default: cfn/paramters.json)
  --region <region>      AWS リージョン (default: ap-northeast-1)
  --profile <name>       AWS CLI プロファイル
  --image-tag <tag>      初期イメージタグ (default: initial)
  -h, --help             ヘルプ表示
`);
}

const { values } = parseArgs({
  args: process.argv.slice(2),
  options: {
    'param-file': { type: 'string', default: 'cfn/paramters.json' },
    region: { type: 'string', default: 'ap-northeast-1' },
    profile: { type: 'string', default: '' },
    'image-tag': { type: 'string', default: 'initial' },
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
const imageTag = values['image-tag']!;
process.env.AWS_DEFAULT_REGION = region;
if (values.profile) process.env.AWS_PROFILE = values.profile;
process.env.AWS_CLI_FILE_ENCODING = 'UTF-8';
process.env.AWS_CLI_OUTPUT_ENCODING = 'UTF-8';
process.env.PYTHONUTF8 = '1';

const cfn = loadParameterFile(paramFile);
const reposParams = cfn.stacks.repos;
const serviceParams = cfn.stacks.service;
const pipelineParams = cfn.stacks.pipeline;
const winservParams = cfn.stacks.winserv;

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

const reposSystemName = requireParam(reposParams, 'SystemName');
const reposEnvironment = requireParam(reposParams, 'Environment');
const codeCommitRepo = requireParam(reposParams, 'CodeCommitRepoName');
const ecrRepo = requireParam(reposParams, 'EcrRepoName');

printStep(1, 'Repos スタックの配備 (00-template-repos.yaml)');
const reposStackName = `${reposSystemName}-${reposEnvironment}-repos`;
deployStack(reposStackName, join(PROJECT_ROOT, 'cfn/00-template-repos.yaml'), {
  ...reposParams,
  InitialImageTag: imageTag,
  SystemName: reposSystemName,
  Environment: reposEnvironment,
  CodeCommitRepoName: codeCommitRepo,
  EcrRepoName: ecrRepo,
});

const ecrRepositoryUri = getStackOutput(reposStackName, 'EcrRepositoryUri');
const codeCommitHttp = getStackOutput(reposStackName, 'CodeCommitCloneUrlHttp');
printOk(`ECR URI      : ${ecrRepositoryUri}`);
printOk(`CodeCommit   : ${codeCommitHttp}`);

const serviceSystemName = requireParam(serviceParams, 'SystemName');
const serviceEnvironment = requireParam(serviceParams, 'Environment');
if (serviceSystemName !== reposSystemName || serviceEnvironment !== reposEnvironment) {
  throw new Error('repos / service の SystemName, Environment が一致していません。cfn/paramters.json を確認してください。');
}

printStep(2, 'Service スタックの配備 (01-template-service.yaml)');
let appImageUri = '';
if (!isPlaceholderImageUri(serviceParams.AppImageUri)) {
  appImageUri = serviceParams.AppImageUri;
  printInfo(`AppImageUri を service パラメータから使用: ${appImageUri}`);
}

if (!appImageUri) {
  try {
    const ecrRepoName = getStackParameter(reposStackName, 'EcrRepoName');
    let resolvedImageTag = imageTag;
    try {
      resolvedImageTag = getStackParameter(reposStackName, 'InitialImageTag');
    } catch {
      // InitialImageTag が無い場合は CLI 引数の image-tag を使用
    }
    appImageUri = `${accountId}.dkr.ecr.${region}.amazonaws.com/${ecrRepoName}:${resolvedImageTag}`;
    printInfo(`AppImageUri を repos パラメータから組み立て: ${appImageUri}`);
  } catch {
    appImageUri = `${ecrRepositoryUri}:${imageTag}`;
    printInfo(`AppImageUri を repos 出力 EcrRepositoryUri から解決: ${appImageUri}`);
  }
}

const serviceStackName = `${serviceSystemName}-${serviceEnvironment}-service`;
deployStack(serviceStackName, join(PROJECT_ROOT, 'cfn/01-template-service.yaml'), {
  ...serviceParams,
  SystemName: serviceSystemName,
  Environment: serviceEnvironment,
  AppImageUri: appImageUri,
});

const ecsClusterName = getStackOutput(serviceStackName, 'ClusterName');
const ecsServiceName = getStackOutput(serviceStackName, 'ServiceName');
const taskDefinitionFamily = getStackOutput(serviceStackName, 'TaskDefinitionFamily');
const taskExecutionRoleArn = getStackOutput(serviceStackName, 'TaskExecutionRoleArn');
const taskRoleArn = getStackOutput(serviceStackName, 'TaskRoleArn');
const albListenerArn = getStackOutput(serviceStackName, 'Listener443Arn');
const tgBlueName = getStackOutput(serviceStackName, 'TgBlueName');
const tgGreenName = getStackOutput(serviceStackName, 'TgGreenName');
const privateFqdn = getStackOutput(serviceStackName, 'PrivateFQDN');

printOk(`Cluster       : ${ecsClusterName}`);
printOk(`Service       : ${ecsServiceName}`);
printOk(`ALB Listener  : ${albListenerArn}`);
printOk(`TG Blue/Green : ${tgBlueName} / ${tgGreenName}`);
printOk(`Private FQDN  : ${privateFqdn}`);

const pipelineSystemName = requireParam(pipelineParams, 'SystemName');
const pipelineEnvironment = requireParam(pipelineParams, 'Environment');
if (pipelineSystemName !== reposSystemName || pipelineEnvironment !== reposEnvironment) {
  throw new Error('repos / pipeline の SystemName, Environment が一致していません。cfn/paramters.json を確認してください。');
}

printStep(3, 'Pipeline スタックの配備 (02-template-pipeline.yaml)');
const codeCommitRepoName = requireParam(pipelineParams, 'CodeCommitRepoName');
const codeCommitBranch = pipelineParams.CodeCommitBranch?.trim() || 'master';
const ecrRepoName = requireParam(pipelineParams, 'EcrRepoName');
const containerName = requireParam(pipelineParams, 'ContainerName');
const containerPort = requireParam(pipelineParams, 'ContainerPort');
const taskCpu = requireParam(pipelineParams, 'TaskCpu');
const taskMemory = requireParam(pipelineParams, 'TaskMemory');
const deploymentConfigName = requireParam(pipelineParams, 'DeploymentConfigName');
const terminationWaitMinutes = requireParam(pipelineParams, 'TerminationWaitMinutes');

const pipelineStackName = `${pipelineSystemName}-${pipelineEnvironment}-pipeline`;
deployStack(pipelineStackName, join(PROJECT_ROOT, 'cfn/02-template-pipeline.yaml'), {
  ...pipelineParams,
  SystemName: pipelineSystemName,
  Environment: pipelineEnvironment,
  CodeCommitRepoName: codeCommitRepoName,
  CodeCommitBranch: codeCommitBranch,
  EcrRepoName: ecrRepoName,
  EcsClusterName: ecsClusterName,
  EcsServiceName: ecsServiceName,
  ContainerName: containerName,
  ContainerPort: containerPort,
  TaskDefinitionFamily: taskDefinitionFamily,
  TaskExecutionRoleArn: taskExecutionRoleArn,
  TaskRoleArn: taskRoleArn,
  TaskCpu: taskCpu,
  TaskMemory: taskMemory,
  AlbListenerArn: albListenerArn,
  TgBlueName: tgBlueName,
  TgGreenName: tgGreenName,
  DeploymentConfigName: deploymentConfigName,
  TerminationWaitMinutes: terminationWaitMinutes,
});
const pipelineName = getStackOutput(pipelineStackName, 'PipelineName');
printOk(`Pipeline Name : ${pipelineName}`);
printOk('EventBridge トリガーが有効になりました');

const winservSystemName = requireParam(winservParams, 'SystemName');
const winservEnvironment = requireParam(winservParams, 'Environment');
if (winservSystemName !== reposSystemName || winservEnvironment !== reposEnvironment) {
  throw new Error('repos / winserv の SystemName, Environment が一致していません。cfn/paramters.json を確認してください。');
}

printStep(4, 'Windows Server スタックの配備 (03-template-winserv.yaml)');
const vpcId = resolveWinservNetworkParam(winservParams.VpcId, serviceStackName, 'VpcId');
const subnetId = resolveWinservNetworkParam(winservParams.SubnetId, serviceStackName, 'PrivateSubnet1Id');
const amiId = resolveLatestWindows2025AmiId(winservParams.AmiId);
const winservStackName = `${winservSystemName}-${winservEnvironment}-winserv`;
deployStack(winservStackName, join(PROJECT_ROOT, 'cfn/03-template-winserv.yaml'), {
  ...winservParams,
  SystemName: winservSystemName,
  Environment: winservEnvironment,
  VpcId: vpcId,
  SubnetId: subnetId,
  AmiId: amiId,
});

const instanceId = getStackOutput(winservStackName, 'InstanceId');
const instancePrivateIp = getStackOutput(winservStackName, 'InstancePrivateIp');
const instanceSgId = getStackOutput(winservStackName, 'InstanceSgId');
printOk(`Instance ID  : ${instanceId}`);
printOk(`Private IP   : ${instancePrivateIp}`);
printOk(`Instance SG  : ${instanceSgId}`);

console.log(`
============================================================
  完了: リソース配備
============================================================
  次の手順:
    1) Windows Server で変更前画面を確認
    2) npm run git-push で CodeCommit へ push
    3) Pipeline 完了後に Windows Server で変更後画面を確認
`);

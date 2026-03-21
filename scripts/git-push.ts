/**
 * scripts/git-push.ts
 *
 * Step5:
 *  - work/ 配下に CodeCommit リポジトリを clone
 *  - 現在のワークスペースのソースファイルを clone 済みリポジトリへ同期
 *  - commit / push を実行
 */

import { parseArgs } from 'node:util';
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { basename, dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  commandExists,
  execLive,
  printInfo,
  printOk,
  printStep,
  printWarn,
} from './lib/utils.js';
import { getCallerIdentity, getStackOutput } from './lib/aws.js';
import {
  configCredentialHelper,
  ensureBranch,
  ensureUserIdentity,
  isGitRepo,
  pushBranch,
  stageAndCommit,
  upsertRemote,
} from './lib/git.js';

const __filename = fileURLToPath(import.meta.url);
const PROJECT_ROOT = join(dirname(__filename), '..');
const WORK_ROOT = join(PROJECT_ROOT, 'work');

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

  if (!parsed?.stacks?.repos) {
    throw new Error(`パラメータファイルが不正です: ${paramFilePath} (stacks.repos が必要)`);
  }
  if (!parsed?.stacks?.pipeline) {
    throw new Error(`パラメータファイルが不正です: ${paramFilePath} (stacks.pipeline が必要)`);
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
  npx tsx scripts/git-push.ts [options]

オプション:
  --param-file <path>          CFN パラメータJSON (default: cfn/paramters.json)
  --region <region>            AWS リージョン (default: ap-northeast-1)
  --profile <name>             AWS CLI プロファイル
  --target-dir <path>          clone 先ディレクトリ (default: work/<repo-name>)
  --branch <branch>            push 対象ブランチ (default: pipeline.CodeCommitBranch または master)
  --commit-message <message>   コミットメッセージ
  -h, --help                   ヘルプ表示
`);
}

const { values } = parseArgs({
  args: process.argv.slice(2),
  options: {
    'param-file': { type: 'string', default: 'cfn/paramters.json' },
    region: { type: 'string', default: 'ap-northeast-1' },
    profile: { type: 'string', default: '' },
    'target-dir': { type: 'string', default: '' },
    branch: { type: 'string', default: '' },
    'commit-message': { type: 'string', default: 'chore: sync deployment sources' },
    help: { type: 'boolean', short: 'h', default: false },
  },
  strict: true,
  allowPositionals: false,
});

if (values.help) {
  printUsage();
  process.exit(0);
}

function shouldExclude(relPath: string): boolean {
  const normalized = relPath.replace(/\\/g, '/');
  const excludedExact = new Set([
    '.git',
    '.gitkeep',
    'work',
    'cfn/paramters.json',
    'scripts/.env',
  ]);
  const excludedPrefixes = [
    '.git/',
    '.angular/',
    '.vscode/',
    'node_modules/',
    'dist/',
    'work/',
    'coverage/',
    'tmp/',
    'out-tsc/',
  ];

  if (excludedExact.has(normalized)) return true;
  return excludedPrefixes.some((prefix) => normalized.startsWith(prefix));
}

function clearDirectoryExceptGit(dir: string): void {
  if (!existsSync(dir)) return;
  for (const name of readdirSync(dir)) {
    if (name === '.git') continue;
    rmSync(join(dir, name), { recursive: true, force: true });
  }
}

function syncWorkspaceToTarget(sourceRoot: string, targetRoot: string): void {
  const entries = readdirSync(sourceRoot, { withFileTypes: true });
  for (const entry of entries) {
    const sourcePath = join(sourceRoot, entry.name);
    const relPath = relative(sourceRoot, sourcePath);
    if (shouldExclude(relPath)) continue;

    const targetPath = join(targetRoot, relPath);
    if (entry.isDirectory()) {
      cpSync(sourcePath, targetPath, { recursive: true, force: true });
    } else if (entry.isFile()) {
      mkdirSync(dirname(targetPath), { recursive: true });
      cpSync(sourcePath, targetPath, { force: true });
    }
  }
}

const region = values.region!;
const paramFile = values['param-file']!;

const cfn = loadParameterFile(paramFile);
const reposParams = cfn.stacks.repos;
const pipelineParams = cfn.stacks.pipeline;

const systemName = requireParam(reposParams, 'SystemName');
const environment = requireParam(reposParams, 'Environment');
const codeCommitRepoName = requireParam(reposParams, 'CodeCommitRepoName');
const branch = values.branch || pipelineParams.CodeCommitBranch?.trim() || 'master';
const commitMessage = values['commit-message']!;

process.env.AWS_DEFAULT_REGION = region;
if (values.profile) process.env.AWS_PROFILE = values.profile;
process.env.AWS_CLI_FILE_ENCODING = 'UTF-8';
process.env.AWS_CLI_OUTPUT_ENCODING = 'UTF-8';
process.env.PYTHONUTF8 = '1';

printStep(0, '前提条件の確認');
for (const cmd of ['aws', 'git'] as const) {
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

const reposStackName = `${systemName}-${environment}-repos`;
const cloneUrl = getStackOutput(reposStackName, 'CodeCommitCloneUrlHttp');
const targetDir = values['target-dir']
  ? join(PROJECT_ROOT, values['target-dir'])
  : join(WORK_ROOT, codeCommitRepoName);

printStep(5, 'work 配下へリポジトリ clone / 同期');
mkdirSync(dirname(targetDir), { recursive: true });

if (!existsSync(targetDir)) {
  printInfo(`clone 実行: ${cloneUrl}`);
  execLive('git', ['clone', cloneUrl, targetDir]);
} else if (!isGitRepo(targetDir)) {
  throw new Error(`ターゲットディレクトリが git リポジトリではありません: ${targetDir}`);
} else {
  printInfo(`既存 clone を再利用: ${targetDir}`);
}

upsertRemote(targetDir, 'origin', cloneUrl);
configCredentialHelper(targetDir);
ensureUserIdentity(targetDir);
ensureBranch(targetDir, branch);

printInfo('ターゲットリポジトリを同期中...');
clearDirectoryExceptGit(targetDir);
syncWorkspaceToTarget(PROJECT_ROOT, targetDir);
printOk(`同期完了: ${relative(PROJECT_ROOT, targetDir).replace(/\\/g, '/')}`);

printStep(6, 'commit / push');
const committed = stageAndCommit(targetDir, commitMessage);
if (committed) {
  printOk(`コミット完了: ${commitMessage}`);
} else {
  printWarn('コミット対象の差分はありませんでした');
}

printInfo(`origin/${branch} へ push 中...`);
pushBranch(targetDir, 'origin', branch);
printOk('push 完了');

console.log(`
============================================================
  完了: ソース同期と CodeCommit push
============================================================
  Clone URL         : ${cloneUrl}
  Local Repo        : ${targetDir}
  Branch            : ${branch}
  Repository        : ${basename(targetDir)}
  Commit Created    : ${committed ? 'yes' : 'no'}
  次のステップ     : CodePipeline の実行を待機（約 5-10 分）
`);
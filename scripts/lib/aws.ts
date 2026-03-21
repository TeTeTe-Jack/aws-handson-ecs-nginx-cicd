/**
 * scripts/lib/aws.ts
 * AWS CLI (CloudFormation / ECR) 操作のヘルパー。
 * process.env.AWS_DEFAULT_REGION / AWS_PROFILE は呼び出し元が設定済みであることを前提とする。
 */
import { exec, execLive, execPipeInput, printInfo } from './utils.js';

interface StackResourceSummary {
  LogicalResourceId: string;
  PhysicalResourceId?: string;
  ResourceType: string;
  ResourceStatus?: string;
}

interface S3ObjectVersion {
  Key: string;
  VersionId?: string;
}

function execJson<T>(args: string[]): T {
  const raw = exec('aws', [...args, '--output', 'json']);
  return JSON.parse(raw) as T;
}

/**
 * `aws cloudformation deploy` でスタックを作成または更新する。
 * --no-fail-on-empty-changeset を付けているため変更なしでも成功する。
 */
export function deployStack(
  stackName: string,
  templatePath: string,
  params: Record<string, string> = {},
): void {
  const args: string[] = [
    'cloudformation', 'deploy',
    '--stack-name',    stackName,
    '--template-file', templatePath,
    '--no-fail-on-empty-changeset',
    '--capabilities',  'CAPABILITY_IAM', 'CAPABILITY_NAMED_IAM',
  ];
  const entries = Object.entries(params);
  if (entries.length > 0) {
    args.push('--parameter-overrides', ...entries.map(([k, v]) => `${k}=${v}`));
  }
  execLive('aws', args);
}

/**
 * CloudFormation スタックの Output 値を取得する。
 * キーが存在しない場合は throw する。
 */
export function getStackOutput(stackName: string, outputKey: string): string {
  const val = exec('aws', [
    'cloudformation', 'describe-stacks',
    '--stack-name', stackName,
    '--query',      `Stacks[0].Outputs[?OutputKey=='${outputKey}'].OutputValue`,
    '--output',     'text',
  ]);
  if (!val || val === 'None') {
    throw new Error(`出力キー '${outputKey}' がスタック '${stackName}' に存在しません`);
  }
  return val;
}

/**
 * CloudFormation スタックの Parameter 値を取得する。
 * キーが存在しない場合は throw する。
 */
export function getStackParameter(stackName: string, parameterKey: string): string {
  const val = exec('aws', [
    'cloudformation', 'describe-stacks',
    '--stack-name', stackName,
    '--query', `Stacks[0].Parameters[?ParameterKey=='${parameterKey}'].ParameterValue`,
    '--output', 'text',
  ]);
  if (!val || val === 'None') {
    throw new Error(`パラメータキー '${parameterKey}' がスタック '${stackName}' に存在しません`);
  }
  return val;
}

/** `aws ecr get-login-password` の結果を `docker login` に stdin でパイプする。 */
export function ecrLogin(accountId: string, region: string): void {
  printInfo('ECR にログイン中...');
  const password = exec('aws', ['ecr', 'get-login-password', '--output', 'text']);
  const registry = `${accountId}.dkr.ecr.${region}.amazonaws.com`;
  execPipeInput('docker', ['login', '--username', 'AWS', '--password-stdin', registry], password);
}

/** 現在の IAM プリンシパルのアカウント ID と ARN を返す。 */
export function getCallerIdentity(): { accountId: string; arn: string } {
  const raw = exec('aws', ['sts', 'get-caller-identity', '--output', 'json']);
  const parsed = JSON.parse(raw) as { Account: string; Arn: string };
  return { accountId: parsed.Account, arn: parsed.Arn };
}

/** CloudFormation スタックが存在するか確認する。 */
export function stackExists(stackName: string): boolean {
  try {
    exec('aws', ['cloudformation', 'describe-stacks', '--stack-name', stackName, '--output', 'json']);
    return true;
  } catch {
    return false;
  }
}

/** CloudFormation スタックのリソース一覧を返す。 */
export function listStackResources(stackName: string): StackResourceSummary[] {
  const resources: StackResourceSummary[] = [];
  let nextToken = '';

  while (true) {
    const args = ['cloudformation', 'list-stack-resources', '--stack-name', stackName] as string[];
    if (nextToken) args.push('--next-token', nextToken);

    const page = execJson<{
      StackResourceSummaries?: StackResourceSummary[];
      NextToken?: string;
    }>(args);

    resources.push(...(page.StackResourceSummaries ?? []));
    if (!page.NextToken) break;
    nextToken = page.NextToken;
  }

  return resources;
}

/** 指定タイプのスタックリソースの PhysicalResourceId 一覧を返す。 */
export function listStackResourcePhysicalIds(stackName: string, resourceType: string): string[] {
  return listStackResources(stackName)
    .filter((resource) => resource.ResourceType === resourceType && resource.PhysicalResourceId)
    .map((resource) => resource.PhysicalResourceId!);
}

/** CloudFormation スタック削除を開始する。 */
export function deleteStack(stackName: string): void {
  execLive('aws', ['cloudformation', 'delete-stack', '--stack-name', stackName]);
}

/** CloudFormation スタック削除完了を待機する。 */
export function waitForStackDelete(stackName: string): void {
  execLive('aws', ['cloudformation', 'wait', 'stack-delete-complete', '--stack-name', stackName]);
}

function deleteS3ObjectBatch(bucketName: string, objects: S3ObjectVersion[]): void {
  if (objects.length === 0) return;
  const payload = JSON.stringify({ Objects: objects, Quiet: true });
  execLive('aws', ['s3api', 'delete-objects', '--bucket', bucketName, '--delete', payload]);
}

/** S3 バケット内のオブジェクト/バージョン/削除マーカーをすべて削除する。 */
export function emptyS3Bucket(bucketName: string): void {
  while (true) {
    const versionsPage = execJson<{
      Versions?: S3ObjectVersion[];
      DeleteMarkers?: S3ObjectVersion[];
    }>(['s3api', 'list-object-versions', '--bucket', bucketName]);

    const versionObjects = [
      ...(versionsPage.Versions ?? []),
      ...(versionsPage.DeleteMarkers ?? []),
    ].map(({ Key, VersionId }) => ({ Key, VersionId }));

    if (versionObjects.length === 0) break;

    for (let index = 0; index < versionObjects.length; index += 100) {
      deleteS3ObjectBatch(bucketName, versionObjects.slice(index, index + 100));
    }
  }

  while (true) {
    const objectsPage = execJson<{
      Contents?: Array<{ Key: string }>;
    }>(['s3api', 'list-objects-v2', '--bucket', bucketName]);

    const objects = (objectsPage.Contents ?? []).map(({ Key }) => ({ Key }));
    if (objects.length === 0) break;

    for (let index = 0; index < objects.length; index += 100) {
      deleteS3ObjectBatch(bucketName, objects.slice(index, index + 100));
    }
  }
}

/** ECR リポジトリ内のイメージをすべて削除する。 */
export function emptyEcrRepository(repositoryName: string): void {
  while (true) {
    const page = execJson<{
      imageIds?: Array<{ imageDigest?: string; imageTag?: string }>;
    }>(['ecr', 'list-images', '--repository-name', repositoryName]);

    const imageIds = page.imageIds ?? [];
    if (imageIds.length === 0) break;

    for (let index = 0; index < imageIds.length; index += 100) {
      const batch = imageIds.slice(index, index + 100);
      execLive('aws', [
        'ecr',
        'batch-delete-image',
        '--repository-name', repositoryName,
        '--image-ids',
        ...batch.map((image) => {
          if (image.imageDigest) return `imageDigest=${image.imageDigest}`;
          return `imageTag=${image.imageTag}`;
        }),
      ]);
    }
  }
}

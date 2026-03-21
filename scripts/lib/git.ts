/**
 * scripts/lib/git.ts
 * git 操作のヘルパー。
 * git コマンドは `-C <dir>` フラグで作業ディレクトリを指定するため、
 * カレントディレクトリを変えずに呼び出せる。
 */
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { exec, execLive, printInfo } from './utils.js';

const git     = (dir: string, args: string[]): string  => exec('git',    ['-C', dir, ...args]);
const gitLive = (dir: string, args: string[]): void    => execLive('git', ['-C', dir, ...args]);

/** `.git/` ディレクトリが存在するか確認する。 */
export function isGitRepo(dir: string): boolean {
  return existsSync(join(dir, '.git'));
}

/** git リポジトリを初期化し、ブランチを作成する。 */
export function initRepo(dir: string, branch: string): void {
  gitLive(dir, ['init']);
  try { gitLive(dir, ['checkout', '-b', branch]); } catch { /* 既に存在する場合は無視 */ }
}

/**
 * CodeCommit HTTPS 認証ヘルパーをローカルリポジトリに設定する。
 * `!` プレフィックスは git がシェル経由でコマンドを実行するための記法。
 * Windows では Git for Windows (MinGW sh)、Linux/macOS では sh/bash が使われる。
 */
export function configCredentialHelper(dir: string): void {
  gitLive(dir, ['config', '--local', 'credential.helper', '!aws codecommit credential-helper $@']);
  gitLive(dir, ['config', '--local', 'credential.UseHttpPath', 'true']);
}

/** user.email が未設定の場合、ローカルリポジトリに一時設定する。 */
export function ensureUserIdentity(dir: string): void {
  try {
    git(dir, ['config', '--get', 'user.email']);
  } catch {
    gitLive(dir, ['config', '--local', 'user.email', 'deploy-bot@example.com']);
    gitLive(dir, ['config', '--local', 'user.name', 'Deploy Bot']);
    printInfo('git user.email / user.name をローカルに一時設定しました');
  }
}

/** リモートを追加する。既に存在する場合は URL を更新する。 */
export function upsertRemote(dir: string, name: string, url: string): void {
  const remotes = git(dir, ['remote']).split('\n').filter(Boolean);
  if (remotes.includes(name)) {
    gitLive(dir, ['remote', 'set-url', name, url]);
  } else {
    gitLive(dir, ['remote', 'add', name, url]);
  }
}

/** 指定ブランチに切り替える。存在しない場合は作成する。 */
export function ensureBranch(dir: string, branch: string): void {
  let current: string;
  try { current = git(dir, ['rev-parse', '--abbrev-ref', 'HEAD']); }
  catch { current = ''; }
  if (current === branch) return;

  const exists = git(dir, ['branch', '--list', branch]).trim() !== '';
  if (exists) { gitLive(dir, ['checkout', branch]); }
  else        { gitLive(dir, ['checkout', '-b', branch]); }
}

/**
 * 全変更をステージングしてコミットする。
 * 変更がなければコミットせず false を返す。
 */
export function stageAndCommit(dir: string, message: string): boolean {
  gitLive(dir, ['add', '--all']);
  const status = git(dir, ['status', '--porcelain']);
  if (!status) {
    printInfo('コミットする変更はありません (既にコミット済み)');
    return false;
  }
  gitLive(dir, ['commit', '-m', message]);
  return true;
}

/** `branch` を `remote` にプッシュする。 */
export function pushBranch(dir: string, remote: string, branch: string): void {
  gitLive(dir, ['push', remote, `${branch}:${branch}`]);
}

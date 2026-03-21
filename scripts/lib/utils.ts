/**
 * scripts/lib/utils.ts
 * ログ出力・シェルコマンド実行のユーティリティ。
 */
import { spawnSync, type SpawnSyncOptions } from 'node:child_process';

const SEP = '─'.repeat(60);
const DBL = '═'.repeat(60);

function withAwsNoPager(cmd: string, args: string[]): string[] {
  if (cmd !== 'aws') return args;
  if (args.includes('--no-cli-pager')) return args;
  return ['--no-cli-pager', ...args];
}

export function printStep(n: number, msg: string): void {
  console.log(`\n${SEP}\n  STEP ${n} : ${msg}\n${SEP}`);
}
export const printOk   = (msg: string): void => console.log(`  [OK] ${msg}`);
export const printInfo = (msg: string): void => console.log(`  [--] ${msg}`);
export const printWarn = (msg: string): void => console.error(`  [!!] ${msg}`);

export function printSummary(lines: string[]): void {
  console.log(`\n${DBL}\n  初回デプロイが完了しました!\n${DBL}\n`);
  for (const l of lines) console.log(l);
  console.log('');
}

/**
 * コマンドを実行し、stdout を文字列で返す。
 * stderr はターミナルに垂れ流す。終了コードが 0 以外なら throw。
 */
export function exec(cmd: string, args: string[], opts: SpawnSyncOptions = {}): string {
  const resolvedArgs = withAwsNoPager(cmd, args);
  const r = spawnSync(cmd, resolvedArgs, {
    encoding: 'utf-8',
    stdio: ['inherit', 'pipe', 'inherit'],
    env: { ...process.env, AWS_PAGER: '' },
    ...opts,
  });
  if (r.error) throw r.error;
  if (r.status !== 0) {
    throw new Error(`Command failed (exit ${r.status ?? 'null'}): ${cmd} ${resolvedArgs.join(' ')}`);
  }
  return (r.stdout as string).trim();
}

/**
 * コマンドを実行し、全 stdio をターミナルに引き継ぐ (リアルタイム出力)。
 * 終了コードが 0 以外なら throw。
 */
export function execLive(cmd: string, args: string[]): void {
  const resolvedArgs = withAwsNoPager(cmd, args);
  const r = spawnSync(cmd, resolvedArgs, { stdio: 'inherit', env: { ...process.env, AWS_PAGER: '' } });
  if (r.error) throw r.error;
  if (r.status !== 0) {
    throw new Error(`Command failed (exit ${r.status ?? 'null'}): ${cmd} ${resolvedArgs.join(' ')}`);
  }
}

/**
 * `input` を stdin にパイプしてコマンドを実行する。
 * stdout/stderr はターミナルに引き継ぐ。終了コードが 0 以外なら throw。
 */
export function execPipeInput(cmd: string, args: string[], input: string): void {
  const resolvedArgs = withAwsNoPager(cmd, args);
  const r = spawnSync(cmd, resolvedArgs, {
    input,
    encoding: 'utf-8',
    stdio: ['pipe', 'inherit', 'inherit'],
    env: { ...process.env, AWS_PAGER: '' },
  });
  if (r.error) throw r.error;
  if (r.status !== 0) {
    throw new Error(`Command failed (exit ${r.status ?? 'null'}): ${cmd} ${resolvedArgs.join(' ')}`);
  }
}

/** PATH にコマンドが存在するか確認する (ENOENT 検出)。 */
export function commandExists(cmd: string): boolean {
  const r = spawnSync(cmd, ['--version'], { stdio: 'ignore' });
  if (r.error) return (r.error as NodeJS.ErrnoException).code !== 'ENOENT';
  return true;
}

/** Docker デーモンが起動しているか確認する。 */
export function isDockerDaemonRunning(): boolean {
  const r = spawnSync('docker', ['info'], { stdio: 'ignore' });
  return !r.error && r.status === 0;
}

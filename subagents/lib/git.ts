import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const exec = promisify(execFile);

export function stripGitTerminator(output: string): string {
  return output.endsWith('\n') ? output.slice(0, -1) : output;
}

export async function git(cwd: string, ...args: string[]): Promise<string> {
  const { stdout } = await exec('git', args, { cwd, maxBuffer: 4 * 1024 * 1024 });
  return stripGitTerminator(stdout);
}

export function repositoryRoot(cwd: string): Promise<string> {
  return git(cwd, 'rev-parse', '--show-toplevel');
}

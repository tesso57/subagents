import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { stripGitTerminator } from './git.ts';

const DEFAULT_MAX_CONCURRENT = 4;
const Config = z.object({ maxConcurrent: z.number().default(DEFAULT_MAX_CONCURRENT) });

export function loadConcurrencyLimit(cwd: string): number {
  let root = cwd;
  try {
    root = stripGitTerminator(execFileSync('git', ['rev-parse', '--show-toplevel'], { cwd, encoding: 'utf8' }));
  } catch { }

  try {
    const config = Config.safeParse(JSON.parse(readFileSync(join(root, '.pi', 'subagents.json'), 'utf8')));
    if (!config.success) throw new Error('maxConcurrent must be a positive integer');
    return config.data.maxConcurrent;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return DEFAULT_MAX_CONCURRENT;
    throw error;
  }
}

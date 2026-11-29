import { readFileSync, realpathSync } from 'node:fs';
import { basename, dirname, join, relative, resolve, isAbsolute, sep } from 'node:path';
import { leavesRepository } from './inheritance.ts';
import { parseFrontmatter } from '@earendil-works/pi-coding-agent';
import { AgentFrontmatter, type Agent } from '../model/launch.ts';

export function loadAgent(root: string, selector: string): Agent {
  const base=realpathSync(root);
  const named=/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(selector);
  let logical=named ? join(base,'.pi','agents',`${selector}.md`) : resolve(base,selector);
  if (!named && isAbsolute(selector)) {
    let ancestor=logical, rootAlias:string | undefined;
    while (true) {
      try {if (realpathSync(ancestor)===base) rootAlias=ancestor;} catch {   }
      const parent=dirname(ancestor);if(parent===ancestor) break;ancestor=parent;
    }
    if (rootAlias) logical=join(base,relative(rootAlias,logical));
  }
  const name=named ? selector : basename(logical,'.md');
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(name) || (!named && !logical.endsWith('.md'))) throw new Error('Invalid agent path or name');
  const inside=(path:string)=>{const rel=relative(base,path);return rel!=='' && rel!=='..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);};
  if (!inside(logical) || leavesRepository(logical,base)) throw new Error('Agent must be inside repository');
  const path=realpathSync(logical);
  if (!inside(path)) throw new Error('Agent must be inside repository');
  const relativePath=relative(base,logical);
  const contents = readFileSync(path, 'utf8');
  const { frontmatter, body } = parseFrontmatter<Record<string, unknown>>(contents);
  if (frontmatter.name !== name) throw new Error('Invalid agent frontmatter');
  const header = AgentFrontmatter.safeParse(frontmatter);
  if (!header.success) {
    const field = header.error.issues[0]?.path[0];
    if (field === 'model' || field === 'tools') throw new Error(`Invalid ${field}`);
    throw new Error('Invalid agent frontmatter');
  }
  const { description, model, tools } = header.data;
  return { name, relativePath, description, prompt: body.trim(), path, contents, model, tools };
}

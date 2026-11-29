import { getAgentDir } from '@earendil-works/pi-coding-agent';
import { relative } from 'node:path';
import type { QueuedRequest } from '../domain/delegation.ts';
import type { LaunchInput } from '../model/launch.ts';
import type { RunnerEffects } from '../service/coordinator.ts';
import { loadAgent } from './agents.ts';
import { createChildSession, lastAvailableAssistantText } from './child.ts';
import { validateExtensionGraph } from './extension-graph.ts';
import { mapWorktreeExtensions, mapWorktreeSkills } from './inheritance.ts';
import { mapContextFiles } from './parent-prompts.ts';
import { mcpFingerprint } from './parent.ts';
import { assertSameProjectExtensions, configuredProjectExtensions } from './resources.ts';
import { mapParentSkills, mapRuntimeSkills } from './skills.ts';
import { checkProjectResources, prepareWorktree, validateWorktreeSkillLinks, worktreeCwd, WorktreeCreationError } from './worktree.ts';

async function openChildSession(request: QueuedRequest<LaunchInput>, signal: AbortSignal, effects: RunnerEffects) {
  const parentCwd = request.child.cwd;
  const options = { ...request.child, signal, ask: effects.ask };
  if (request.workspace === 'worktree') {
    const { root, base, definition } = request;
    await checkProjectResources(root, base);
    if (signal.aborted) throw new Error('Aborted before creating worktree');
    let worktree: Awaited<ReturnType<typeof prepareWorktree>>;
    try {
      worktree = await prepareWorktree(root, request.id, base, signal);
    } catch (error) {
      if (error instanceof WorktreeCreationError && error.worktree) effects.recordWorktree(error.worktree);
      throw error;
    }
    effects.recordWorktree(worktree);
    if (signal.aborted) throw new Error('Aborted after creating worktree');
    await validateWorktreeSkillLinks(root, worktree.path);
    options.cwd = worktreeCwd(root, parentCwd, worktree.path);
    options.extraExtensions = mapWorktreeExtensions(root, worktree.path, options.extraExtensions ?? []);
    if (!options.noExtensions) {
      const configured = mapWorktreeExtensions(root, worktree.path, request.configuredExtensions);
      assertSameProjectExtensions(configured, await configuredProjectExtensions(options.cwd, getAgentDir(), options.projectTrusted ?? false));
    }
    validateExtensionGraph(request.extensionGraph, root, worktree.path);
    options.extraSkills = mapWorktreeSkills(root, worktree.path, options.extraSkills ?? []);
    options.parentContextFiles = mapContextFiles(root, worktree.path, options.parentContextFiles ?? [], parentCwd);
    if (options.expectedSkills) options.expectedSkills = mapParentSkills(root, worktree.path, options.expectedSkills);
    if (options.parentRuntimeSkills) options.parentRuntimeSkills = mapRuntimeSkills(root, worktree.path, options.parentRuntimeSkills, parentCwd);
    const worktreeDefinition = loadAgent(worktree.path, definition.relativePath);
    if (worktreeDefinition.contents !== definition.contents || relative(worktree.path, worktreeDefinition.path) !== relative(root, definition.path)) {
      throw new Error(`Worktree agent definition differs from requested definition; retained ${options.cwd}`);
    }
  }
  if (signal.aborted) throw new Error('Aborted before starting');
  if (request.mcpSnapshot && mcpFingerprint(parentCwd, getAgentDir()) !== request.mcpSnapshot) {
    throw new Error('Parent MCP configuration changed; reload before starting a child');
  }
  const child = createChildSession(options);
  delete request.child.runtimeApiKey;
  return child;
}

export function createRunner() {
  const sessions = new Map<string, {
    child: Awaited<ReturnType<typeof createChildSession>>;
    steering: Map<Promise<string>, string>;
    closing: boolean;
  }>();

  function run(request: QueuedRequest<LaunchInput>, signal: AbortSignal, effects: RunnerEffects): Promise<string> {
    const { id, task } = request;
    return openChildSession(request, signal, effects).then(async child => {
      const active = { child, steering: new Map<Promise<string>, string>(), closing: false };
      sessions.set(id, active);
      let steeringAtAbort: string[] = [];
      let initialSteering: string[] = [];
      let executionFailure: Error | undefined;
      const abort = () => {
        steeringAtAbort = [...child.session.getSteeringMessages()];
        void child.session.abort();
      };
      signal.addEventListener('abort', abort, { once: true });
      try {
        if (signal.aborted) throw new Error('Aborted before prompt');
        initialSteering = effects.takeSteering();
        await child.session.prompt([task, ...initialSteering.map(message => `Additional instruction: ${message}`)].join('\n\n'));
        const last = child.session.messages.findLast(message => message.role === 'assistant');
        if (last?.role === 'assistant' && (last.stopReason === 'error' || last.stopReason === 'aborted')) {
          throw new Error(last.errorMessage || last.stopReason);
        }
        return child.session.getLastAssistantText() ?? '';
      } catch (error) {
        const failure = error instanceof Error ? error : new Error(String(error));
        Object.assign(failure, { partial: lastAvailableAssistantText(child.session) });
        executionFailure = failure;
        throw failure;
      } finally {
        signal.removeEventListener('abort', abort);
        active.closing = true;
        sessions.delete(id);
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          if (active.steering.size) await Promise.race([
            Promise.allSettled([...active.steering.keys()]),
            new Promise<void>(resolve => { timer = setTimeout(resolve, 1000); }),
          ]);
          const unconfirmedSteering = [...(executionFailure ? initialSteering : []), ...active.steering.values()];
          const unconsumedSteering = [...child.session.getSteeringMessages()];
          const counts = new Map<string, number>();
          for (const message of unconsumedSteering) counts.set(message, (counts.get(message) ?? 0) + 1);
          for (const message of steeringAtAbort) {
            const count = counts.get(message) ?? 0;
            if (count > 0) counts.set(message, count - 1);
            else unconsumedSteering.push(message);
          }
          effects.recordSteering({ unconfirmedSteering, unconsumedSteering });
        } finally {
          if (timer) clearTimeout(timer);
          active.steering.clear();
          try { await child.dispose(); }
          catch (error) {
            if (!executionFailure) throw error;
            const cleanupMessage = error instanceof Error ? error.message : String(error);
            executionFailure.message += `\nChild cleanup failed: ${cleanupMessage}`;
            throw executionFailure;
          }
        }
      }
    });
  }

  function steer(id: string, message: string) {
    const active = sessions.get(id);
    if (!active) return undefined;
    return (async () => {
      const operation = active.child.session.steer(message);
      active.steering.set(operation, message);
      try {
        const delivery = await operation;
        return { delivery: active.closing ? 'unconfirmed' as const : delivery };
      } finally {
        active.steering.delete(operation);
      }
    })();
  }

  return { run, steer };
}

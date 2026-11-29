import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';
import { toToolParameters } from '../../lib/pi-schema.ts';
import type { LaunchInput } from '../model/launch.ts';
import {
  ChildIdParameters, ReplyParameters, ResultParameters, StartParameters, StatusParameters, SteerParameters, WaitParameters,
} from '../model/tools.ts';
import type { Coordinator } from '../service/coordinator.ts';
import type { Notifications } from './notifications.ts';
import type { captureParentSession } from './parent.ts';

const text = (data: unknown) => ({ content: [{ type: 'text' as const, text: JSON.stringify(data) }], details: {} });

class StartedSubagentError extends Error {
  readonly id: string;
  constructor(message: string, id: string) { super(message); this.id = id; }
}

async function safe(operation: () => Promise<unknown> | unknown) {
  try { return text(await operation()); }
  catch (error) {
    return {
      ...text({
        error: error instanceof Error ? error.message : String(error),
        ...(error instanceof StartedSubagentError ? { id: error.id } : {}),
      }),
      isError: true,
    };
  }
}

export function registerTools(
  pi: ExtensionAPI,
  manager: (ctx: ExtensionContext) => Coordinator<LaunchInput>,
  prepareLaunch: ReturnType<typeof captureParentSession>['prepareLaunch'],
  notifications: Notifications,
): void {
  function waitFor(coordinator: Coordinator<LaunchInput>, ids: string[], cursor: number, signal?: AbortSignal) {
    return notifications.wait(() => coordinator.wait(ids, cursor, signal), signal);
  }

  async function enqueueChild(params: StartParameters, signal: AbortSignal | undefined, ctx: ExtensionContext) {
    const { input, warning } = await prepareLaunch(params, signal, ctx);
    if (signal?.aborted) throw new Error('Subagent start aborted');
    const coordinator = manager(ctx);
    const id = coordinator.start(input);
    const state = params.mode === 'background' ? coordinator.status(id).state : undefined;
    return { coordinator, id, warning, state };
  }

  pi.registerTool({
    name: 'subagent_start', label: 'Start subagent', parameters: toToolParameters(StartParameters),
    description: 'Start a repository agent by name or repository-local Markdown path. Choose background or wait and shared or worktree explicitly.',
    async execute(_id, params, signal, _update, ctx) {
      return safe(async () => {
        const { coordinator, id, warning, state } = await enqueueChild(params, signal, ctx);
        if (signal?.aborted) {
          coordinator.stop(id);
          throw new StartedSubagentError('Subagent start aborted', id);
        }
        if (params.mode === 'background') return { id, state, warning };
        try {
          const result = await waitFor(coordinator, [id], 0, signal);
          if (signal?.aborted) throw new Error('Subagent start aborted');
          return { id, warning, ...result };
        } catch (error) {
          coordinator.stop(id);
          throw new StartedSubagentError(error instanceof Error ? error.message : String(error), id);
        }
      });
    },
  });
  pi.registerTool({
    name: 'subagent_wait', label: 'Wait for subagents',
    description: 'Wait for completion or a stop delay from a listed child, or a question from any child. Preserve the returned cursor.',
    parameters: toToolParameters(WaitParameters),
    async execute(_id, params, signal, _update, ctx) {
      return safe(() => waitFor(manager(ctx), params.ids, params.cursor ?? 0, signal));
    },
  });
  pi.registerTool({
    name: 'subagent_result', label: 'Read subagent result', description: 'Read a page of a completed child result.',
    parameters: toToolParameters(ResultParameters),
    async execute(_id, params, _signal, _update, ctx) {
      return safe(() => manager(ctx).result(params.id, params.offset, params.limit));
    },
  });
  pi.registerTool({
    name: 'subagent_status', label: 'Subagent status', description: 'Inspect child states and retained worktrees.',
    parameters: toToolParameters(StatusParameters),
    async execute(_id, _params, _signal, _update, ctx) { return safe(() => manager(ctx).list()); },
  });
  pi.registerTool({
    name: 'subagent_steer', label: 'Steer subagent',
    description: 'Queue an instruction for a running child; queued is not proof the model consumed it.',
    parameters: toToolParameters(SteerParameters),
    async execute(_id, params, _signal, _update, ctx) {
      return safe(() => manager(ctx).steer(params.id, params.message));
    },
  });
  pi.registerTool({
    name: 'subagent_reply', label: 'Reply to subagent', description: 'Reply to a child question using its request id.',
    parameters: toToolParameters(ReplyParameters),
    async execute(_id, params, _signal, _update, ctx) {
      return safe(() => { manager(ctx).reply(params.id, params.requestId, params.answer); return { ok: true }; });
    },
  });
  pi.registerTool({
    name: 'subagent_stop', label: 'Stop subagent', description: 'Request a child stop; check status for completion.',
    parameters: toToolParameters(ChildIdParameters),
    async execute(_id, params, _signal, _update, ctx) {
      return safe(() => { manager(ctx).stop(params.id); return { requested: true }; });
    },
  });
}

import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';
import { loadConcurrencyLimit } from '../lib/config.ts';
import { Notifications } from './adapter/notifications.ts';
import { captureParentSession } from './adapter/parent.ts';
import { createRunner } from './adapter/runner.ts';
import { registerTools } from './adapter/tools.ts';
import type { LaunchInput } from './model/launch.ts';
import { Coordinator } from './service/coordinator.ts';

export function registerDelegation(pi: ExtensionAPI): void {
  const parent = captureParentSession(pi);
  const runner = createRunner();
  const notifications = new Notifications(event => {
    pi.sendMessage({
      customType: 'subagents-event',
      content: `Subagent ${event.id} ${event.type}. Call subagent_status or subagent_wait for details.`,
      display: false,
    }, { triggerTurn: true, deliverAs: 'followUp' });
  });
  let coordinator: Coordinator<LaunchInput> | undefined;

  function manager(ctx: ExtensionContext) {
    if (coordinator) return coordinator;
    if (parent.isClosed) throw new Error('coordinator is closed');
    coordinator = new Coordinator(loadConcurrencyLimit(ctx.cwd), runner.run, event => notifications.notify(event), runner.steer);
    return coordinator;
  }

  registerTools(pi, manager, parent.prepareLaunch, notifications);
  pi.on('session_shutdown', async () => {
    parent.close();
    notifications.close();
    await coordinator?.shutdown();
  });
}

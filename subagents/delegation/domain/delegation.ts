import { z } from 'zod';

export const Request = z.object({ agent: z.string(), task: z.string() });
export type Request = z.infer<typeof Request>;
export type QueuedRequest<Input extends Request> = Input & { id: string };

const Worktree = z.object({
  path: z.string(),
  branch: z.string(),
  base: z.string(),
  creation: z.literal('unverified').optional(),
}).readonly();
export type Worktree = z.infer<typeof Worktree>;

const Question = z.object({ id: z.string(), requestId: z.string(), message: z.string() }).readonly();
export type Question = z.infer<typeof Question>;

const Event = z.object({ seq: z.int().positive(), id: z.string(), type: z.string(), data: z.unknown().optional() }).readonly();
export type Event = z.infer<typeof Event>;

const SteeringReport = z.object({
  unconsumedSteering: z.array(z.string()),
  unconfirmedSteering: z.array(z.string()).optional(),
});
export type SteeringReport = z.infer<typeof SteeringReport>;

const ExecutionResult = z.discriminatedUnion('state', [
  z.object({ state: z.literal('completed'), result: z.string() }),
  z.object({ state: z.literal('failed'), result: z.string().optional(), error: z.string().optional() }),
]);
export type ExecutionResult = z.infer<typeof ExecutionResult>;

const Identity = z.strictObject({ id: z.string(), agent: z.string(), worktree: Worktree.optional() });
const Outcome = SteeringReport.extend({ result: z.string().optional(), error: z.string().optional() });
export const TerminalState = z.enum(['completed', 'failed', 'stopped']);
const FinishedDelegation = Identity.extend({
  state: TerminalState,
  outcome: Outcome,
});
export type FinishedDelegation = Readonly<z.infer<typeof FinishedDelegation>>;

export const Delegation = z.discriminatedUnion('state', [
  Identity.extend({ state: z.enum(['queued', 'starting', 'running', 'waiting_for_parent']) }),
  Identity.extend({ state: z.literal('stopping'), delaySeq: z.int().positive().optional() }),
  FinishedDelegation,
]).readonly();
export type Delegation = z.infer<typeof Delegation>;

export function isFinished(delegation: Delegation): delegation is FinishedDelegation {
  return 'outcome' in delegation;
}

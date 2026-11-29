import { randomUUID } from 'node:crypto';
import {
  isFinished,
  type Event,
  type ExecutionResult,
  type QueuedRequest,
  type Request,
  type SteeringReport,
  type Worktree,
} from '../domain/delegation.ts';
import { DelegationSession } from '../domain/session.ts';

export type RunnerEffects = {
  ask(message: string): Promise<string>;
  takeSteering(): string[];
  recordWorktree(worktree: Worktree): void;
  recordSteering(report: SteeringReport): void;
};

type Runner<Input extends Request> = (
  request: QueuedRequest<Input>, signal: AbortSignal, effects: RunnerEffects,
) => Promise<string>;

type SteeringReceipt = { delivery: 'queued' | 'handled' | 'unconfirmed' };
type DeliverSteering = (id: string, message: string) => Promise<SteeringReceipt> | undefined;
type Execution = {
  controller: AbortController;
  steering?: SteeringReport;
  stopTimer?: ReturnType<typeof setTimeout>;
};
type Reply = { resolve(answer: string): void; reject(error: Error): void };

const STOP_DELAY_MS = 11_000;

function splitsSurrogatePair(text: string, offset: number): boolean {
  if (offset <= 0 || offset >= text.length) return false;
  const before = text.charCodeAt(offset - 1);
  const after = text.charCodeAt(offset);
  return before >= 0xD800 && before <= 0xDBFF && after >= 0xDC00 && after <= 0xDFFF;
}

function safePageEnd(text: string, offset: number, limit: number): number {
  let end = Math.min(offset + limit, text.length);
  if (splitsSurrogatePair(text, end)) end = end === offset + 1 ? end + 1 : end - 1;
  return end;
}

export class Coordinator<Input extends Request = Request> {
  private readonly session: DelegationSession<Input>;
  private readonly runner: Runner<Input>;
  private readonly notify?: (event: Event) => void;
  private readonly deliverSteering?: DeliverSteering;
  private readonly executions = new Map<string, Execution>();
  private readonly replies = new Map<string, Reply>();
  private readonly listeners = new Set<() => void>();
  private readonly events: Event[] = [];

  constructor(limit: number, runner: Runner<Input>, notify?: (event: Event) => void, deliverSteering?: DeliverSteering) {
    this.session = new DelegationSession(limit);
    this.runner = runner;
    this.notify = notify;
    this.deliverSteering = deliverSteering;
  }

  start(input: Input): string {
    const id = randomUUID();
    this.session.enqueue(id, input);
    this.emit(id, 'queued');
    this.pump();
    return id;
  }

  status(id: string) {
    return this.session.get(id);
  }

  list() {
    return [...this.session.all()].map(delegation => {
      const { id, agent, state, worktree } = delegation;
      const outcome = isFinished(delegation) ? delegation.outcome : undefined;
      return {
        id, agent, state,
        stopDelayed: (state === 'stopping' && delegation.delaySeq !== undefined) || undefined,
        resultAvailable: outcome?.result !== undefined,
        error: outcome?.error,
        unconsumedSteering: outcome?.unconsumedSteering,
        unconfirmedSteering: outcome?.unconfirmedSteering,
        worktree,
      };
    });
  }

  result(id: string, offset = 0, limit = 10000) {
    if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 10000) {
      throw new Error('Invalid result range');
    }
    const delegation = this.session.get(id);
    const result = isFinished(delegation) ? delegation.outcome.result : undefined;
    if (result === undefined) throw new Error('Result not available');
    if (offset > result.length || splitsSurrogatePair(result, offset)) {
      throw new Error('Invalid result offset: splits a Unicode surrogate pair or exceeds the result');
    }
    const end = safePageEnd(result, offset, limit);
    return { text: result.slice(offset, end), offset, total: result.length, next: end < result.length ? end : null };
  }

  private emit(id: string, type: string, data?: unknown): void {
    const event = Object.freeze({ seq: this.events.length + 1, id, type, data });
    this.events.push(event);
    for (const listener of [...this.listeners]) listener();
    try { if (!this.session.isClosed) this.notify?.(event); } catch { }
  }

  private pump(): void {
    for (;;) {
      const id = this.session.next();
      if (id === undefined) return;
      void this.execute(id);
    }
  }

  private launch(id: string, execution: Execution): Promise<string> {
    const request = this.session.acquire(id);
    const { signal } = execution.controller;
    this.emit(id, 'starting');
    signal.throwIfAborted();
    this.session.begin(id);
    this.emit(id, 'running');
    signal.throwIfAborted();
    return this.runner(request, signal, {
      ask: message => this.ask(id, message),
      takeSteering: () => this.session.takeSteering(id),
      recordWorktree: worktree => this.session.recordWorktree(id, worktree),
      recordSteering: report => { execution.steering = report; },
    });
  }

  private async execute(id: string): Promise<void> {
    const execution: Execution = { controller: new AbortController() };
    this.executions.set(id, execution);
    let result: ExecutionResult = { state: 'failed' };
    try {
      result = { state: 'completed', result: await this.launch(id, execution) };
    } catch (error) {
      result = {
        state: 'failed',
        error: error instanceof Error ? error.message : String(error),
        result: error && typeof error === 'object' && 'partial' in error && typeof error.partial === 'string'
          ? error.partial : undefined,
      };
    } finally {
      if (execution.stopTimer !== undefined) {
        clearTimeout(execution.stopTimer);
        delete execution.stopTimer;
      }
      this.executions.delete(id);
      const { finished, questions } = this.session.finish(id, result, execution.steering);
      for (const { requestId } of questions) this.takeReply(requestId).reject(new Error('Child stopped before reply'));
      const { outcome, state } = finished;
      this.emit(id, state, {
        resultAvailable: outcome.result !== undefined,
        error: outcome.error,
        unconsumedSteering: outcome.unconsumedSteering,
        unconfirmedSteering: outcome.unconfirmedSteering,
      });
      this.pump();
    }
  }

  ask(id: string, message: string): Promise<string> {
    const requestId = randomUUID();
    this.session.ask({ requestId, id, message });
    return new Promise((resolve, reject) => {
      this.replies.set(requestId, { resolve, reject });
      this.emit(id, 'question', { requestId, message });
    });
  }

  reply(id: string, requestId: string, answer: string): void {
    this.session.answer(id, requestId);
    this.takeReply(requestId).resolve(answer);
    this.emit(id, 'answered', { requestId });
  }

  private takeReply(requestId: string): Reply {
    const reply = this.replies.get(requestId)!;
    this.replies.delete(requestId);
    return reply;
  }

  steer(id: string, message: string): SteeringReceipt | Promise<SteeringReceipt> {
    this.session.assertCanSteer(id);
    const receipt = this.deliverSteering?.(id, message);
    if (receipt) return receipt;
    this.session.queueSteering(id, message);
    return { delivery: 'queued' };
  }

  stop(id: string): void {
    const stop = this.session.stop(id);
    if (!stop) return;
    if (stop.state === 'stopped') {
      this.emit(id, 'stopped', stop.outcome);
      return;
    }
    const execution = this.executions.get(id)!;
    execution.stopTimer = setTimeout(() => {
      delete execution.stopTimer;
      if (this.session.reportStopDelay(id, this.events.length + 1)) this.emit(id, 'stop_delayed');
    }, STOP_DELAY_MS);
    execution.controller.abort();
    for (const { requestId } of stop.questions) {
      const reply = this.takeReply(requestId);
      this.emit(id, 'question_cancelled', { requestId });
      reply.reject(new Error('Child stopped'));
    }
  }

  private readWaitSnapshot(ids: string[], cursor: number) {
    const questions = this.session.pendingQuestions();
    const delegations = ids.map(id => this.session.get(id));
    const stopDelayed = delegations.flatMap(delegation => {
      const seq = delegation.state === 'stopping' ? delegation.delaySeq : undefined;
      return seq !== undefined && seq > cursor ? [{ id: delegation.id, seq }] : [];
    });
    const done = delegations.filter(isFinished).map(({ id, state, worktree, outcome }) => {
      const { result, error, unconsumedSteering, unconfirmedSteering } = outcome;
      return {
        id, state, worktree,
        result: result !== undefined && result.length > 10000
          ? `${result.slice(0, safePageEnd(result, 0, 10000))}\n[truncated; use subagent_result]` : result,
        error, unconsumedSteering, unconfirmedSteering,
      };
    });
    if (!questions.length && !done.length && !stopDelayed.length) return undefined;
    const events = this.events.slice(cursor, cursor + 50);
    const nextCursor = events.at(-1)?.seq ?? cursor;
    return { events, questions, done, stopDelayed, cursor: nextCursor, hasMore: nextCursor < this.events.length };
  }

  private waitForChange(signal?: AbortSignal): Promise<void> {
    return new Promise((resolve, reject) => {
      const cleanup = () => {
        this.listeners.delete(wake);
        signal?.removeEventListener('abort', abort);
      };
      const wake = () => { cleanup(); resolve(); };
      const abort = () => { cleanup(); reject(new Error('Wait aborted')); };
      this.listeners.add(wake);
      signal?.addEventListener('abort', abort, { once: true });
      if (signal?.aborted) abort();
    });
  }

  async wait(ids: string[], cursor = 0, signal?: AbortSignal) {
    if (ids.length === 0) throw new Error('Provide at least one child ID');
    if (!Number.isSafeInteger(cursor) || cursor < 0 || cursor > this.events.length) throw new Error('Invalid event cursor');
    ids.forEach(id => this.session.get(id));
    for (;;) {
      if (signal?.aborted) throw new Error('Wait aborted');
      const snapshot = this.readWaitSnapshot(ids, cursor);
      if (snapshot) return snapshot;
      await this.waitForChange(signal);
    }
  }

  private assertShutdownNotTimedOut(): void {
    const delayed = [...this.executions.keys()].flatMap(id => {
      const delegation = this.session.get(id);
      const seq = delegation.state === 'stopping' ? delegation.delaySeq : undefined;
      return seq !== undefined ? [{ id, seq }] : [];
    });
    if (delayed.length === this.session.activeCount) {
      delayed.sort((left, right) => left.seq - right.seq);
      throw new Error(`Timed out waiting for child aborts: ${delayed.map(child => child.id).join(', ')}`);
    }
  }

  async shutdown(): Promise<void> {
    this.session.close();
    for (const { id } of this.session.all()) this.stop(id);
    while (this.session.activeCount > 0) {
      this.assertShutdownNotTimedOut();
      await this.waitForChange();
    }
  }
}

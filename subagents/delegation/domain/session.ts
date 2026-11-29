import {
  isFinished,
  type Delegation,
  type ExecutionResult,
  type FinishedDelegation,
  type Question,
  type QueuedRequest,
  type Request,
  type SteeringReport,
  type Worktree,
} from './delegation.ts';

export class DelegationSession<Input extends Request> {
  private readonly delegations = new Map<string, Delegation>();
  private readonly queue = new Map<string, QueuedRequest<Input>>();
  private readonly questions = new Map<string, Question>();
  private readonly steering = new Map<string, string[]>();
  private readonly limit: number;
  private active = 0;
  private closed = false;

  constructor(limit: number) {
    if (!Number.isInteger(limit) || limit < 1) throw new Error('maxConcurrent must be a positive integer');
    this.limit = limit;
  }

  get isClosed(): boolean {
    return this.closed;
  }

  get activeCount(): number {
    return this.active;
  }

  close(): void {
    this.closed = true;
  }

  all() {
    return this.delegations.values();
  }

  get(id: string): Delegation {
    const delegation = this.delegations.get(id);
    if (!delegation) throw new Error(`Unknown child: ${id}`);
    return delegation;
  }

  enqueue(id: string, input: Input): void {
    if (this.closed) throw new Error('coordinator is closed');
    if (this.delegations.has(id)) throw new Error(`Child already exists: ${id}`);
    const request = { ...input, id };
    this.queue.set(id, request);
    this.delegations.set(id, { id, agent: request.agent, state: 'queued' });
  }

  next(): string | undefined {
    if (this.closed || this.active >= this.limit) return undefined;
    return this.queue.keys().next().value;
  }

  acquire(id: string): QueuedRequest<Input> {
    const request = this.queue.get(id);
    if (!request || this.next() !== id) throw new Error(`Child cannot acquire an execution slot: ${id}`);
    this.queue.delete(id);
    this.active++;
    this.delegations.set(id, { ...this.get(id), state: 'starting' });
    return request;
  }

  begin(id: string): void {
    const delegation = this.get(id);
    if (delegation.state !== 'starting') throw new Error(`Child is not starting: ${id}`);
    this.delegations.set(id, { ...delegation, state: 'running' });
  }

  recordWorktree(id: string, worktree: Worktree): void {
    this.delegations.set(id, { ...this.get(id), worktree });
  }

  pendingQuestions(): Question[] {
    return Array.from(this.questions.values(), question => ({ ...question }));
  }

  ask(question: Question): void {
    const delegation = this.get(question.id);
    if (delegation.state !== 'running' && delegation.state !== 'waiting_for_parent') throw new Error('Child is not running');
    this.questions.set(question.requestId, question);
    this.delegations.set(question.id, { ...delegation, state: 'waiting_for_parent' });
  }

  answer(id: string, requestId: string): void {
    if (this.questions.get(requestId)?.id !== id) throw new Error('Question is no longer pending');
    this.questions.delete(requestId);
    for (const question of this.questions.values()) {
      if (question.id === id) return;
    }
    this.delegations.set(id, { ...this.get(id), state: 'running' });
  }

  assertCanSteer(id: string): void {
    const delegation = this.get(id);
    if (delegation.state === 'stopping' || isFinished(delegation)) {
      throw new Error('Child is stopping or has already finished');
    }
  }

  queueSteering(id: string, message: string): void {
    const pending = this.steering.get(id) ?? [];
    pending.push(message);
    this.steering.set(id, pending);
  }

  takeSteering(id: string): string[] {
    const pending = this.steering.get(id) ?? [];
    this.steering.delete(id);
    return pending;
  }

  stop(id: string) {
    const delegation = this.get(id);
    if (delegation.state === 'stopping' || isFinished(delegation)) return undefined;
    if (delegation.state === 'queued') {
      this.queue.delete(id);
      const outcome = { unconsumedSteering: this.takeSteering(id) };
      this.delegations.set(id, { ...delegation, state: 'stopped', outcome });
      return { state: 'stopped' as const, outcome };
    }
    this.delegations.set(id, { ...delegation, state: 'stopping' });
    return { state: 'stopping' as const, questions: this.cancelQuestions(id) };
  }

  reportStopDelay(id: string, seq: number): boolean {
    const delegation = this.get(id);
    if (delegation.state !== 'stopping' || delegation.delaySeq !== undefined) return false;
    this.delegations.set(id, { ...delegation, delaySeq: seq });
    return true;
  }

  finish(id: string, execution: ExecutionResult, steering?: SteeringReport) {
    const delegation = this.get(id);
    if (delegation.state === 'queued' || isFinished(delegation)) throw new Error(`Child is not executing: ${id}`);
    const { agent, worktree, state } = delegation;
    const finished: FinishedDelegation = {
      id, agent, worktree,
      state: state === 'stopping' ? 'stopped' : execution.state,
      outcome: {
        result: execution.result,
        error: execution.state === 'failed' ? execution.error : undefined,
        unconsumedSteering: [...this.takeSteering(id), ...(steering?.unconsumedSteering ?? [])],
        unconfirmedSteering: steering?.unconfirmedSteering,
      },
    };
    this.active--;
    this.delegations.set(id, finished);
    return { finished, questions: this.cancelQuestions(id) };
  }

  private cancelQuestions(id: string): Question[] {
    const cancelled: Question[] = [];
    for (const [requestId, question] of this.questions) {
      if (question.id !== id) continue;
      this.questions.delete(requestId);
      cancelled.push(question);
    }
    return cancelled;
  }
}

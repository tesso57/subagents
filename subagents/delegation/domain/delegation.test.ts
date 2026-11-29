import assert from 'node:assert/strict';
import test from 'node:test';
import { Delegation } from './delegation.ts';

test('keeps outcomes and stop delays on their respective delegation states', () => {
  const identity = { id: 'request', agent: 'worker' };
  const outcome = { result: 'partial output', error: 'startup failed', unconsumedSteering: [] };
  assert.deepEqual(Delegation.parse({ ...identity, state: 'failed', outcome }), { ...identity, state: 'failed', outcome });
  assert.equal(Delegation.safeParse({ ...identity, state: 'running', outcome }).success, false);
  assert.equal(Delegation.safeParse({ ...identity, state: 'completed' }).success, false);

  assert.equal(Delegation.safeParse({ ...identity, state: 'stopping', delaySeq: 1 }).success, true);
  assert.equal(Delegation.safeParse({ ...identity, state: 'stopped', outcome, delaySeq: 1 }).success, false);
});

import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import type { Event, Request } from '../domain/delegation.ts';
import { Coordinator } from './coordinator.ts';

test('queues children at concurrency limit and starts the next after completion', async () => {
  const release: (() => void)[] = [];
  const starts: string[] = [];
  const c = new Coordinator(1, async (job) => { starts.push(job.id); await new Promise<void>(r => release.push(r)); return 'done'; });
  const a = c.start({agent:'a',task:'one'}), b = c.start({agent:'b',task:'two'});
  await new Promise(r => setImmediate(r));
  assert.deepEqual(starts, [a]);
  assert.equal(c.status(b).state, 'queued');
  release.shift()!();
  await c.wait([a]);
  await new Promise(r => setImmediate(r));
  assert.deepEqual(starts, [a,b]);
  release.shift()!();
  await c.wait([b]);
});

test('waiting for a child ignores ordinary events and returns an outstanding question', async () => {
  let release!: () => void;
  const c = new Coordinator(1, async (_job, _signal, effects) => {
    await new Promise<void>(r => { release = r; });
    return await effects.ask('Which option?');
  });
  const id = c.start({agent:'worker',task:'decide'});
  let finished = false;
  const waiting = c.wait([id]).then(r => { finished = true; return r; });
  await new Promise(r => setImmediate(r));
  assert.equal(finished,false);
  release();
  const result = await waiting;
  assert.equal(result.questions[0].message,'Which option?');
  c.reply(id,result.questions[0].requestId,'A');
  await new Promise(r => setImmediate(r));
  assert.equal(c.result(id).text,'A');
});

test('notifies parent about questions and terminal results', async () => {
 const notified:string[]=[];
 const c=new Coordinator(1,async (_job,_signal,effects)=>{await effects.ask('help'); return 'finished';},e=>notified.push(e.type));
 const id=c.start({agent:'worker',task:'ask'});
 await new Promise(r=>setImmediate(r));
 const question=(await c.wait([id])).questions[0];
 c.reply(id,question.requestId,'yes');
 await new Promise(r=>setImmediate(r));
 assert.ok(notified.includes('question'));
 assert.ok(notified.includes('completed'));
});

test('steering a queued child preserves the instruction until it starts', async () => {
 let release!:()=>void; const received:string[]=[];
 const c=new Coordinator(1,async (job,_signal,effects)=>{
   if(job.agent==='first') await new Promise<void>(r=>{release=r});
   else received.push(...effects.takeSteering());
   return 'ok';
 });
 const a=c.start({agent:'first',task:'one'}); const b=c.start({agent:'second',task:'two'});
 c.steer(b,'new context');
 release(); await c.wait([a]); await new Promise(r=>setImmediate(r));
 assert.deepEqual(received,['new context']);
});

test('long results are truncated in wait and remain available for paging', async () => {
 const result='x'.repeat(30000);
 const c=new Coordinator(1,async()=>result);
 const id=c.start({agent:'worker',task:'large'});
 await new Promise(r=>setImmediate(r));
 const waited=await c.wait([id]);
 assert.ok(waited.done[0].result!.length < result.length);
 assert.equal(c.result(id,20000,10000).text,'x'.repeat(10000));
});

test('shutdown waits for running child cleanup before resolving', async () => {
 let cleaned=false, started!:()=>void;
 const ready=new Promise<void>(r=>{started=r});
 const c=new Coordinator(1,async(_job,signal)=>{
  started(); await new Promise<void>(r=>signal.addEventListener('abort',()=>r(),{once:true}));
  await new Promise(r=>setTimeout(r,20)); cleaned=true; return '';
 });
 c.start({agent:'worker',task:'work'}); await ready;
 await c.shutdown(); assert.equal(cleaned,true);
});

test('failed children retain partial output', async () => {
 const c=new Coordinator(1,async()=>{const e=new Error('provider failed') as Error & {partial:string};e.partial='partial investigation';throw e;});
 const id=c.start({agent:'worker',task:'work'});
 const result=await c.wait([id]);
 assert.equal(result.done[0].state,'failed');
 assert.equal(result.done[0].result,'partial investigation');
});

test('wait rejects an empty child list instead of hanging', async () => {
 const c=new Coordinator(1,async()=> 'ok');
 const signal=AbortSignal.timeout(100);
 await assert.rejects(c.wait([],0,signal),/at least one child/i);
});

test('wait rejects invalid or future event cursors', async () => {
 const c=new Coordinator(1,async()=> 'ok');
 const id=c.start({agent:'worker',task:'test'});
 for (const cursor of [-1,0.5,Number.NaN,10000]) await assert.rejects(c.wait([id],cursor),/cursor/i);
});

test('event pages contain consecutive events after every valid cursor', async () => {
 const history: Event[] = [];
 const c = new Coordinator(1, async () => 'done', event => history.push(event));
 const ids: string[] = [];
 for (let i = 0; i < 31; i++) {
  const id = c.start({agent:'worker',task:String(i)});
  await c.wait([id]);
  ids.push(id);
 }
 assert.equal(history.length, 124);
 assert.ok(history.every((event, index) => event.seq === index + 1));
 assert.equal(Reflect.set(history[0], 'seq', 1000), false);
 for (let cursor = 0; cursor <= history.length; cursor++) {
  const page = await c.wait([ids[0]], cursor);
  const remaining: number = history.length - cursor;
  const pageLength = Math.min(50, remaining);
  assert.equal(page.events.length, pageLength);
  for (const [index, event] of page.events.entries()) {
   assert.deepEqual(event, history[cursor + index]);
  }
  assert.equal(page.cursor, cursor + pageLength);
  assert.equal(page.hasMore, remaining > 50);
 }
 const oldEnd = history.length;
 await c.wait([c.start({agent:'worker',task:'new'})]);
 assert.deepEqual((await c.wait([ids[0]], oldEnd)).events, history.slice(oldEnd));
});

test('returned cursors preserve the global event prefix as the log grows', {timeout: 2000}, async t => {
 const history: Event[] = [];
 let finish!: () => void;
 const work = new Promise<void>(resolve => { finish = resolve; });
 const c = new Coordinator(2, async () => { await work; return 'done'; }, event => history.push(event));
 const tracked = c.start({agent:'tracked',task:'hold a slot'});
 const asking = c.start({agent:'asking',task:'ask a question'});
 const stopped = c.start({agent:'queued',task:'stop before running'});
 c.stop(stopped);
 for (let i = 0; i < 50; i++) c.start({agent:'queued',task:String(i)});
 void c.ask(asking, 'First question').catch(() => {});

 try {
  const first = await c.wait([tracked], 0, t.signal);
  assert.equal(first.events.length, 50);
  assert.equal(first.cursor, 50);
  assert.equal(first.hasMore, true);
  assert.ok(first.events.some(event => event.id === stopped && event.type === 'stopped'));
  assert.deepEqual(first.done, []);
  assert.deepEqual(first.questions.map(question => question.id), [asking]);

  c.reply(asking, first.questions[0].requestId, 'answered');
  const cancellation = new AbortController();
  const blocked = c.wait([tracked], first.cursor, cancellation.signal);
  try {
   const turn = Symbol('wait is pending');
   const outcome = await Promise.race([blocked, new Promise(resolve => setImmediate(resolve, turn))]);
   assert.equal(outcome, turn);
  } finally {
   cancellation.abort();
   await assert.rejects(blocked, /Wait aborted/);
  }

  void c.ask(asking, 'Second question').catch(() => {});
  const secondEnd = history.length;
  const secondWait = c.wait([tracked], first.cursor, t.signal);
  const afterSecond = c.start({agent:'queued',task:'append after the second snapshot'});
  const second = await secondWait;
  assert.equal(second.cursor, secondEnd);
  assert.equal(second.hasMore, false);

  const tail = await c.wait([tracked], second.cursor, t.signal);
  assert.deepEqual(tail.events.map(event => event.id), [afterSecond]);
  const emptyWait = c.wait([tracked], tail.cursor, t.signal);
  const afterEmpty = c.start({agent:'queued',task:'append after the empty snapshot'});
  const empty = await emptyWait;
  assert.deepEqual(empty.events, []);
  assert.equal(empty.cursor, tail.cursor);
  assert.equal(empty.hasMore, false);

  const last = await c.wait([tracked], empty.cursor, t.signal);
  assert.deepEqual(last.events.map(event => event.id), [afterEmpty]);
  assert.equal(last.cursor, history.length);
  assert.deepEqual([first, second, tail, empty, last].flatMap(page => page.events), history);
 } finally {
  finish();
  await c.shutdown();
 }
});

test('reports unconsumed instructions when a queued child is stopped', async () => {
 let release!:()=>void;
 const c=new Coordinator(1,async()=>{await new Promise<void>(r=>{release=r});return 'done';});
 const first=c.start({agent:'first',task:'work'}),queued=c.start({agent:'second',task:'work'});
 c.steer(queued,'Important direction');c.stop(queued);
 const result=await c.wait([queued]);
 const stopped=result.events.find(event=>event.id===queued && event.type==='stopped');
 assert.deepEqual((stopped?.data as any)?.unconsumedSteering,['Important direction']);
 release();await c.wait([first]);
});

test('shows stopping while an aborted child is still cleaning up', async () => {
 let finish!:()=>void;let ready!:()=>void;const started=new Promise<void>(r=>{ready=r});
 const c=new Coordinator(1,async(_job,signal)=>{ready();await new Promise<void>(r=>signal.addEventListener('abort',()=>r(),{once:true}));await new Promise<void>(r=>{finish=r;});return '';});
 const id=c.start({agent:'worker',task:'work'});await started;c.stop(id);
 assert.equal(c.status(id).state,'stopping');await new Promise(r=>setImmediate(r));finish();await c.wait([id]);assert.equal(c.status(id).state,'stopped');
});

test('reports a stop delay outside the event page and holds the slot until the runner settles', {timeout: 2000}, async t => {
 t.mock.timers.enable({apis:['setTimeout']});
 let finish!: () => void;
 const starts: string[] = [];
 const c = new Coordinator(1, async (job) => {
  starts.push(job.id);
  if (job.agent === 'stalled') await new Promise<void>(resolve => { finish = resolve; });
  return 'done';
 });
 const id = c.start({agent:'stalled',task:'ignore abort'});
 const next = c.start({agent:'queued',task:'wait for a slot'});
 for (let i = 0; i < 50; i++) c.stop(c.start({agent:'discard',task:String(i)}));

 c.stop(id);
 assert.notEqual(c['executions'].get(id)?.stopTimer, undefined);
 t.mock.timers.tick(10_999);
 assert.equal(c.list()[0].stopDelayed, undefined);
 c.stop(id);
 const waiting = c.wait([id]);
 t.mock.timers.tick(1);
 const first = await waiting;
 assert.equal(c['executions'].get(id)?.stopTimer, undefined);
 assert.equal(first.done.length, 0);
 assert.equal(first.hasMore, true);
 const [delay] = first.stopDelayed;
 assert.equal(delay.id, id);
 assert.ok(delay.seq > first.cursor);
 assert.equal(c.list()[0].stopDelayed, true);
 assert.equal(c.status(id).state, 'stopping');
 assert.equal(c.status(next).state, 'queued');
 assert.deepEqual(starts, [id]);

 const page = await c.wait([id], delay.seq - 1);
 assert.equal(page.events[0].type, 'stop_delayed');
 assert.equal(page.cursor, delay.seq);
 c.stop(id);
 t.mock.timers.tick(11_000);
 const following = c.wait([id], page.cursor);
 finish();
 const terminal = await following;
 assert.deepEqual(terminal.stopDelayed, []);
 assert.equal(terminal.done[0].state, 'stopped');
 assert.equal(terminal.events.some(event => event.type === 'stop_delayed'), false);
 assert.equal(c.list()[0].stopDelayed, undefined);
 assert.equal((await c.wait([next])).done[0].state, 'completed');
 assert.deepEqual(starts, [id, next]);
});

test('shutdown reports remaining delayed children and observes late cleanup', {timeout: 2000}, async t => {
 t.mock.timers.enable({apis:['setTimeout']});
 const releases = new Map<string, () => void>();
 const c = new Coordinator(2, async job => {
  await new Promise<void>(resolve => { releases.set(job.id, resolve); });
  return 'done';
 });
 const first = c.start({agent:'first',task:'work'});
 const second = c.start({agent:'second',task:'work'});
 const queued = c.start({agent:'queued',task:'work'});
 c.stop(first);
 t.mock.timers.tick(11_000);
 const shutdown = c.shutdown();
 const rejected = assert.rejects(shutdown, (error: Error) => {
  assert.match(error.message, /Timed out waiting for child aborts/);
  assert.ok(error.message.includes(first));
  assert.ok(error.message.includes(second));
  assert.ok(!error.message.includes(queued));
  return true;
 });
 assert.equal(c.status(queued).state, 'stopped');
 assert.equal(c.list()[1].stopDelayed, undefined);
 t.mock.timers.tick(11_000);
 await rejected;
 assert.equal(c.status(first).state, 'stopping');
 assert.equal(c.status(second).state, 'stopping');
 const delayed = await c.wait([first]);
 releases.get(first)!();
 releases.get(second)!();
 assert.equal((await c.wait([first], delayed.cursor)).done[0].state, 'stopped');
 await c.shutdown();
 assert.equal(c.status(second).state, 'stopped');
 assert.throws(() => c.start({agent:'closed',task:'work'}), /closed/);
});

test('terminal result preserves undelivered instructions even when its event is on a later page', async () => {
 let release!:()=>void;
 const c=new Coordinator(1,async()=>{await new Promise<void>(r=>{release=r});return 'done';});
 c.start({agent:'blocker',task:'hold'});
 for(let i=0;i<60;i++) c.start({agent:'queued',task:String(i)});
 const last=c.start({agent:'queued',task:'last'});c.steer(last,'Important direction');c.stop(last);
 const result=await c.wait([last]);
 assert.equal(result.hasMore,true);
 assert.deepEqual(result.done[0].unconsumedSteering,['Important direction']);
 const shutdown=c.shutdown();release();await shutdown;
});

test('pages long results without splitting Unicode surrogate pairs', async () => {
 const full='a'.repeat(9999)+'🦊'+'z';const c=new Coordinator(1,async()=>full);const id=c.start({agent:'worker',task:'unicode'});await new Promise(r=>setImmediate(r));
 const first=c.result(id,0,10000);assert.equal(first.text.length,9999);assert.ok(first.text.endsWith('a'));assert.equal(first.next,9999);
 const second=c.result(id,first.next!,1);assert.equal(second.text,'🦊');assert.equal(second.next,10001);
 const last=c.result(id,second.next!,1);assert.equal(first.text+second.text+last.text,full);
 assert.throws(()=>c.result(id,10000,1),/surrogate|unicode/i);
 const waited=await c.wait([id]);const preview=waited.done[0].result!.split('\n[truncated')[0];assert.equal(preview.charCodeAt(preview.length-1),97);
});

test('pre-aborted wait does not return a completed result', async () => {
 const c=new Coordinator(1,async()=> 'done');const id=c.start({agent:'worker',task:'work'});await new Promise(r=>setImmediate(r));
 const controller=new AbortController();controller.abort();await assert.rejects(c.wait([id],0,controller.signal),/abort/i);
});

test('keeps launch requests in the queue only until launch or cancellation', async () => {
 let release!: () => void;
 type Input = Request & { runtimeApiKey: string };
 const c = new Coordinator<Input>(1, async job => {
  assert.equal(job.task, 'first task');
  assert.equal(job.runtimeApiKey, 'placeholder-first');
  await new Promise<void>(resolve => { release = resolve; });
  return 'done';
 });
 const first = c.start({agent:'first',task:'first task',runtimeApiKey:'placeholder-first'});
 const queued = c.start({agent:'queued',task:'second task',runtimeApiKey:'placeholder-queued'});
 assert.equal(c['session']['queue'].has(first), false);
 assert.equal(c['session']['queue'].has(queued), true);
 assert.equal(c['executions'].has(queued), false);
 c.stop(queued);
 assert.equal(c['session']['queue'].has(queued), false);
 assert.deepEqual(c.status(queued), {id:queued,agent:'queued',state:'stopped',outcome:{unconsumedSteering:[]}});
 release();
 const completed = (await c.wait([first])).done[0];
 assert.equal(completed.state, 'completed');
 assert.equal(completed.result, 'done');
 assert.equal(c['executions'].has(first), false);
 assert.doesNotMatch(JSON.stringify(c.status(first)), /first task|placeholder-first/);

 const failed = new Coordinator<Input>(1, async () => { throw new Error('startup failure'); });
 const id = failed.start({agent:'worker',task:'work',runtimeApiKey:'placeholder-failed'});
 const failure = (await failed.wait([id])).done[0];
 assert.equal(failure.state, 'failed');
 assert.equal(failure.error, 'startup failure');
 assert.equal(failed['executions'].has(id), false);
 assert.doesNotMatch(JSON.stringify(failed.status(id)), /placeholder-failed/);
});

test('a completed child and another child question remain visible across separate waits', async () => {
 let finish!:()=>void;
 const c=new Coordinator(2,async(job,_signal,effects)=>{
  if(job.agent==='asking') return await effects.ask('Need a decision');
  await new Promise<void>(resolve=>{finish=resolve});return 'Completed work';
 });
 const asking=c.start({agent:'asking',task:'ask'}),working=c.start({agent:'working',task:'work'});
 const first=await c.wait([working]);
 assert.equal(first.questions[0].id,asking);assert.equal(first.done.length,0);
 finish();
 await new Promise(resolve=>setImmediate(resolve));
 const second=await c.wait([working],first.cursor);
 assert.equal(second.done[0].result,'Completed work');assert.equal(second.questions[0].id,asking);
 c.reply(asking,second.questions[0].requestId,'Use option A');
 const third=await c.wait([asking],second.cursor);
 assert.equal(third.done[0].result,'Use option A');
});

test('keeps a child waiting until all parallel questions have been answered', async () => {
 const c=new Coordinator(1,async(_job,_signal,effects)=>{
  const answers=await Promise.all([effects.ask('First?'),effects.ask('Second?')]);
  return answers.join(', ');
 });
 const id=c.start({agent:'worker',task:'ask in parallel'});
 const waiting=await c.wait([id]);
 assert.equal(waiting.questions.length,2);
 c.reply(id,waiting.questions[1].requestId,'B');
 assert.equal(c.status(id).state,'waiting_for_parent');
 c.reply(id,waiting.questions[0].requestId,'A');
 const result=await c.wait([id],waiting.cursor);
 assert.equal(result.done[0].result,'A, B');
});

test('stopping a child cancels every parallel question before signalling abort', async () => {
 let replyDuringAbort!: () => void;
 let replyError: unknown;
 const c=new Coordinator(1,async(_job,signal,effects)=>{
  signal.addEventListener('abort', () => {
   try { replyDuringAbort(); } catch (error) { replyError = error; }
  }, { once: true });
  await Promise.all([effects.ask('First?'),effects.ask('Second?')]);return 'unexpected';
 });
 const id=c.start({agent:'worker',task:'ask in parallel'});
 const waiting=await c.wait([id]);assert.equal(waiting.questions.length,2);
 replyDuringAbort = () => c.reply(id, waiting.questions[0].requestId, 'too late');
 c.stop(id);
 assert.match(String(replyError), /no longer pending/i);
 const stopped=await c.wait([id],waiting.cursor);
 assert.equal(stopped.done[0].state,'stopped');assert.equal(stopped.questions.length,0);
 assert.equal(stopped.events.filter(event=>event.type==='question_cancelled').length,2);
});

test('returns the retained worktree with a completed child result', async () => {
 const worktree={path:'/tmp/example-worktree',branch:'subagents/example',base:'example-base'};
 const c=new Coordinator(1,async(_job,_signal,effects)=>{effects.recordWorktree(worktree);return 'done';});
 const id=c.start({agent:'worker',task:'work'});const result=await c.wait([id]);
 assert.deepEqual(result.done[0].worktree,worktree);
});

test('returns retained worktrees for failed and stopped children', async () => {
 const worktree={path:'/tmp/example-worktree',branch:'subagents/example',base:'example-base'};
 const failed=new Coordinator(1,async(_job,_signal,effects)=>{effects.recordWorktree(worktree);throw new Error('failed after creation');});const failedId=failed.start({agent:'worker',task:'work'});const failedResult=await failed.wait([failedId]);assert.equal(failedResult.done[0].state,'failed');assert.deepEqual(failedResult.done[0].worktree,worktree);
 const stopped=new Coordinator(1,async(_job,signal,effects)=>{effects.recordWorktree(worktree);await new Promise<void>(resolve=>signal.addEventListener('abort',()=>resolve(),{once:true}));return '';});const stoppedId=stopped.start({agent:'worker',task:'work'});stopped.stop(stoppedId);const stoppedResult=await stopped.wait([stoppedId]);assert.equal(stoppedResult.done[0].state,'stopped');assert.deepEqual(stoppedResult.done[0].worktree,worktree);
});

test('routes parallel questions to the correct child when another child stops', async () => {
 const c=new Coordinator(2,async(job,_signal,effects)=>{
  const answers=await Promise.all([effects.ask(`${job.agent} first`),effects.ask(`${job.agent} second`)]);return answers.join(', ');
 });
 const first=c.start({agent:'first',task:'work'}),second=c.start({agent:'second',task:'work'});
 const snapshot=await c.wait([first,second]);assert.equal(snapshot.questions.length,4);
 const firstQuestions=snapshot.questions.filter(q=>q.id===first),secondQuestions=snapshot.questions.filter(q=>q.id===second);
 assert.throws(()=>c.reply(second,firstQuestions[0].requestId,'wrong child'),/no longer pending/i);
 c.reply(first,firstQuestions[0].requestId,'A');assert.equal(c.status(first).state,'waiting_for_parent');
 c.stop(second);assert.throws(()=>c.reply(second,secondQuestions[0].requestId,'too late'),/no longer pending/i);
 c.reply(first,firstQuestions[1].requestId,'B');
 const firstDone=(await c.wait([first],snapshot.cursor)).done[0],secondDone=(await c.wait([second],snapshot.cursor)).done[0];
 assert.equal(firstDone.state,'completed');assert.equal(firstDone.result,'A, B');assert.equal(secondDone.state,'stopped');
});

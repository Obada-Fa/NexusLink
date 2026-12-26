import { describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { OpencodeApiError, OpencodeTurn, formAnswer, questionsFromForm, type OpencodeClient, type OpencodeQuestion, type OpencodeTurnOptions } from './opencode-turn';
import { OpencodeProgress, sseParser } from './opencode-progress';
import { readOpencodeStats, validOpencodeSession } from './opencode-stats';

type Json = Record<string, any>;
const SID = 'ses_test00000001';
const FORM = {
  id: 'frm_1', sessionID: SID, title: 'Questions', metadata: { kind: 'question', tool: { id: 'call_q' } },
  fields: [
    { key: 'q0', title: 'Location', description: 'Which folder?', type: 'string', custom: true, options: [{ value: 'here', label: 'here', description: 'This folder' }, { value: 'home', label: 'home' }] },
    { key: 'q1', title: 'Extras', description: 'Which extras?', type: 'multiselect', options: [{ value: 'Sound', label: 'Sound' }, { value: 'Undo', label: 'Undo' }] },
  ],
};

/** A server that answers like OpenCode 2.6.7, driven by the test. */
function harness(opts: Partial<OpencodeTurnOptions> = {}, answers: Record<string, (params: Json, body: any) => unknown> = {}) {
  const calls: { op: string; params: Json; body: any }[] = [];
  const log: string[] = [];
  const asked: { id: string; questions: OpencodeQuestion[] }[] = [];
  const events: Json[] = [];
  let send: (e: Json) => void = () => {}, drop = () => {}, listeners = 0;
  const client: OpencodeClient = {
    async call(op, params = {}, body) {
      calls.push({ op, params, body });
      const custom = answers[op];
      if (custom) return custom(params, body);
      if (op === 'session.create') return { data: { id: SID } };
      if (op === 'session.get') return { data: { id: SID, agent: 'build', model: { providerID: 'local', id: 'qwen', variant: 'default' } } };
      if (op === 'session.prompt') return { data: { id: 'msg_user' } };
      if (op === 'session.active') return { data: {} };
      return { data: [] };
    },
    subscribe(onEvent, onEnd) {
      listeners += 1;
      let open = true;
      send = (e) => { if (open) onEvent(e); };
      drop = () => { if (open) { open = false; listeners -= 1; onEnd(); } };
      queueMicrotask(() => onEvent({ type: 'server.connected', data: {} }));
      return () => { if (open) { open = false; listeners -= 1; } };
    },
  };
  const turn = new OpencodeTurn(client, { text: 'hi', directory: '/p', model: 'local/qwen', autoApprove: true, ...opts }, {
    session: (id) => log.push(`session ${id}`),
    emit: (e) => { events.push(e); },
    observe: () => {},
    ask: (id, questions) => asked.push({ id, questions }),
    settled: (id, outcome) => log.push(`${outcome} ${id}`),
    resumed: () => log.push('resumed'),
    end: (error) => log.push(error === undefined ? 'end' : `error: ${error}`),
  }, 1);
  const ev = (type: string, data: Json = {}) => send({ type, data: { sessionID: SID, ...data } });
  return { turn, calls, log, asked, events, ev, raw: (e: Json) => send(e), drop: () => drop(), listeners: () => listeners, ops: () => calls.map((c) => c.op) };
}

describe('a turn through OpenCode v2', () => {
  test('creates the chat, shows text once and finished tools, then ends', async () => {
    const h = harness({ variant: 'xhigh' });
    await h.turn.start();
    expect(h.calls[0]!.body).toEqual({ location: { directory: '/p' }, model: { providerID: 'local', id: 'qwen', variant: 'xhigh' } });
    h.ev('session.inbox.delivered', { inboxID: 'msg_user' });
    h.ev('session.text.delta', { assistantMessageID: 'm1', ordinal: 0, delta: 'Hel' });
    h.ev('session.text.ended', { assistantMessageID: 'm1', ordinal: 0, text: 'Hello' });
    h.ev('session.tool.input.started', { id: 'c1', name: 'shell' });
    h.ev('session.tool.called', { id: 'c1', input: { command: 'ls' } });
    h.ev('session.tool.success', { id: 'c1', content: [{ type: 'text', text: 'a.js' }] });
    h.ev('session.execution.succeeded');
    await Bun.sleep(1);
    expect(h.events.filter((e) => e.kind === 'text-delta').map((e) => e.text).join('')).toBe('Hello');
    expect(h.events.filter((e) => e.refId === 'c1').map((e) => [e.kind, e.toolName, e.toolOutput])).toEqual([['tool-start', 'shell', undefined], ['tool-end', 'shell', 'a.js']]);
    expect(h.log).toEqual([`session ${SID}`, 'end']);
    expect(h.listeners()).toBe(0);
  });

  test('a question waits for the user and carries every answer back', async () => {
    const h = harness();
    await h.turn.start();
    h.ev('session.tool.input.started', { id: 'call_q', name: 'question' });
    h.ev('session.tool.called', { id: 'call_q', input: { questions: [] } });
    h.raw({ type: 'form.created', data: { form: FORM } });
    h.raw({ type: 'form.created', data: { form: FORM } });
    expect(h.asked).toHaveLength(1);
    expect(h.asked[0]!.questions.map((q) => [q.key, q.header, q.question, !!q.multiple, q.custom])).toEqual([
      ['q0', 'Location', 'Which folder?', false, true], ['q1', 'Extras', 'Which extras?', true, false]]);
    expect(await h.turn.answer('frm_1', { q0: 'home' })).toContain('Extras');
    expect(await h.turn.answer('frm_1', { q0: 'home', q1: ['Music'] })).toContain('Pick one');
    expect(h.ops()).not.toContain('session.form.reply');
    expect(await h.turn.answer('frm_1', { q0: 'my/dir', q1: ['Sound'] })).toBeUndefined();
    expect(h.calls.at(-1)).toEqual({ op: 'session.form.reply', params: { sessionID: SID, formID: 'frm_1' }, body: { answer: { q0: 'my/dir', q1: ['Sound'] } } });
    h.raw({ type: 'form.replied', data: { id: 'frm_1', sessionID: SID } });
    h.ev('session.tool.success', { id: 'call_q', content: [{ text: 'User has answered' }] });
    expect(h.events).toEqual([]);
    expect(h.log).toEqual([`session ${SID}`]);
    expect(await h.turn.answer('frm_1', { q0: 'x', q1: ['Sound'] })).toContain('already closed');
  });

  test('an answer OpenCode refuses leaves the question open', async () => {
    let refuse = true;
    const h = harness({}, { 'session.form.reply': () => { if (refuse) throw new OpencodeApiError('no', 'FormInvalidAnswerError'); return undefined; } });
    await h.turn.start();
    h.raw({ type: 'form.created', data: { form: FORM } });
    const good = { q0: 'here', q1: ['Undo'] };
    expect(await h.turn.answer('frm_1', good)).toBe('no');
    refuse = false;
    expect(await h.turn.answer('frm_1', good)).toBeUndefined();
  });

  test('skipping, answering on the PC and foreign or unsupported forms', async () => {
    const h = harness();
    await h.turn.start();
    h.raw({ type: 'form.created', data: { form: { ...FORM, sessionID: 'ses_other' } } });
    expect(h.asked).toHaveLength(0);
    h.raw({ type: 'form.created', data: { form: FORM } });
    h.turn.skip('frm_1');
    expect(h.calls.at(-1)!.op).toBe('session.form.cancel');
    h.raw({ type: 'form.created', data: { form: { ...FORM, id: 'frm_2' } } });
    h.raw({ type: 'form.replied', data: { id: 'frm_2', sessionID: SID } });
    expect(h.log.at(-1)).toBe('answered frm_2');
    h.raw({ type: 'form.created', data: { form: { ...FORM, id: 'frm_3', fields: [{ key: 'u', type: 'external', url: 'https://x' }] } } });
    expect(h.calls.at(-1)).toMatchObject({ op: 'session.form.cancel', params: { formID: 'frm_3' } });
    expect(h.asked).toHaveLength(2);
  });

  test('questions and approvals of a sub-agent belong to the turn', async () => {
    const h = harness();
    await h.turn.start();
    h.raw({ type: 'session.created', data: { sessionID: 'ses_child', parentID: SID } });
    h.raw({ type: 'form.created', data: { form: { ...FORM, sessionID: 'ses_child' } } });
    h.raw({ type: 'permission.asked', data: { id: 'per_1', sessionID: 'ses_child', action: 'edit', resources: ['a'] } });
    h.raw({ type: 'permission.asked', data: { id: 'per_2', sessionID: 'ses_other', action: 'edit', resources: ['a'] } });
    expect(h.asked).toHaveLength(1);
    expect(h.calls.filter((c) => c.op === 'session.permission.reply')).toEqual([{ op: 'session.permission.reply', params: { sessionID: 'ses_child', requestID: 'per_1' }, body: { decision: 'once' } }]);
  });

  test('without approval nothing extra is allowed', async () => {
    const h = harness({ autoApprove: false });
    await h.turn.start();
    h.ev('permission.asked', { id: 'per_1', action: 'edit', resources: ['/etc/x'] });
    expect(h.calls.at(-1)!.body.decision).toBe('reject');
    expect(h.events[0]!.text).toContain('/etc/x');
  });

  test('continuing a chat changes only what differs and shows a question left open', async () => {
    const h = harness({ session: SID, model: 'local/other', plan: true }, { 'session.form.list': () => ({ data: [FORM] }) });
    await h.turn.start();
    expect(h.ops()).toEqual(['session.get', 'session.switchModel', 'session.switchAgent', 'session.form.list', 'session.prompt']);
    expect(h.asked).toHaveLength(1);
    const same = harness({ session: SID });
    await same.turn.start();
    expect(same.ops()).toEqual(['session.get', 'session.form.list', 'session.prompt']);
  });

  test('the end of earlier work is not the end of this message', async () => {
    const h = harness();
    await h.turn.start();
    h.ev('session.execution.succeeded');
    await Bun.sleep(1);
    expect(h.log).not.toContain('end');
    h.ev('session.inbox.delivered', { inboxID: 'msg_user' });
    h.ev('session.execution.succeeded');
    await Bun.sleep(1);
    expect(h.log).toContain('end');
  });

  test('a finished background command wakes the chat up again', async () => {
    const h = harness();
    await h.turn.start();
    h.ev('session.inbox.delivered', { inboxID: 'msg_user' });
    h.ev('session.tool.input.started', { id: 'c1', name: 'shell' });
    h.ev('session.tool.called', { id: 'c1', input: { command: 'npm i', background: true } });
    h.ev('session.execution.succeeded');
    await Bun.sleep(1);
    expect(h.listeners()).toBe(1);
    h.ev('session.execution.started');
    h.ev('session.execution.succeeded');
    await Bun.sleep(1);
    expect(h.log).toEqual([`session ${SID}`, 'end', 'resumed', 'end']);
    expect(h.listeners()).toBe(0);
  });

  test('a broken event stream is picked up again without losing or repeating text', async () => {
    let active = true;
    const h = harness({}, {
      'session.active': () => ({ data: active ? { [SID]: { type: 'running' } } : {} }),
      'session.message.list': () => ({ data: [
        ...(active ? [] : [{ id: 'i', type: 'idle', outcome: 'succeeded' }]),
        { id: 'm1', type: 'assistant', time: { created: Date.now() + 5 }, finish: 'stop', content: [{ type: 'reasoning', text: 'x' }, { type: 'text', text: 'Hello there' }] },
      ] }),
    });
    await h.turn.start();
    h.ev('session.text.delta', { assistantMessageID: 'm1', ordinal: 0, delta: 'Hello' });
    h.drop();
    await Bun.sleep(20);
    expect(h.log).toEqual([`session ${SID}`]);
    active = false;
    h.drop();
    await Bun.sleep(20);
    expect(h.events.map((e) => e.text).join('')).toBe('Hello there');
    expect(h.log.at(-1)).toBe('end');
    expect(h.listeners()).toBe(0);
  });

  test('stop interrupts the work and says nothing more', async () => {
    const h = harness();
    await h.turn.start();
    await h.turn.stop();
    expect(h.calls.at(-1)!.op).toBe('session.interrupt');
    h.ev('session.execution.interrupted', { reason: 'user' });
    expect(h.log).toEqual([`session ${SID}`]);
    expect(h.listeners()).toBe(0);
  });

  test('failures are told in plain words', async () => {
    const gone = harness({ session: SID }, { 'session.get': () => { throw new OpencodeApiError('Session not found', 'SessionNotFoundError'); } });
    await gone.turn.start();
    expect(gone.log).toEqual(['error: This chat no longer exists in OpenCode on the PC. Start a new chat.']);
    const failed = harness();
    await failed.turn.start();
    failed.ev('session.execution.failed', { error: { message: 'Cannot connect to the model' } });
    expect(failed.log.at(-1)).toBe('error: Cannot connect to the model');
  });
});

test('number and yes/no fields are checked and typed', () => {
  const form = { title: 'T', fields: [{ key: 'n', type: 'integer', title: 'Count' }, { key: 'b', type: 'boolean', title: 'Sure?' }] };
  expect(questionsFromForm(form)!.map((q) => q.options.length)).toEqual([0, 2]);
  expect(formAnswer(form, { n: '1.5', b: 'true' })).toContain('needs a number');
  expect(formAnswer(form, { n: '3', b: 'false' })).toEqual({ n: 3, b: false });
  expect(formAnswer(form, null)).toBe('Answer “Count” first.');
});

test('the live step names the file and estimates speed', () => {
  const p = new OpencodeProgress(0);
  const feed = (type: string, created: number, data: Json = {}) => p.feed({ type, created, data });
  feed('session.step.started', 0);
  expect(p.current(0)).toEqual({ phase: 'waiting', label: 'Reading the chat', since: 0 });
  feed('session.step.first-token', 1000);
  feed('session.reasoning.delta', 1000, { delta: 'x'.repeat(36) });
  feed('session.reasoning.delta', 3000, { delta: 'x'.repeat(324) });
  expect(p.current(5000)).toMatchObject({ phase: 'thinking', label: 'Thinking', tokens: 100, tokensPerSecond: 50 });
  feed('session.tool.input.started', 4000, { name: 'write' });
  feed('session.tool.input.delta', 4100, { delta: '{"path": "/p/src/ga' });
  expect(p.current(5000).label).toBe('Writing a file');
  feed('session.tool.input.delta', 4200, { delta: 'me.js", "content": "' });
  expect(p.current(5000)).toMatchObject({ label: 'Writing game.js', since: 4000 });
  feed('session.tool.called', 5000, { input: { path: '/p/src/game.js' } });
  expect(p.current(5000)).toMatchObject({ phase: 'tool', label: 'Editing game.js' });
  p.waitForUser();
  expect(p.current(5000).label).toBe('Waiting for your answer');
});

test('a turn waiting in line or gone quiet says so', () => {
  const p = new OpencodeProgress(0);
  p.feed({ type: 'session.step.started', created: 1000, data: {} });
  p.queuedBehind = 'Horse and rook';
  expect(p.current(500_000).label).toBe('In line: the model is busy with “Horse and rook”');
  p.feed({ type: 'session.reasoning.delta', created: 2000, data: { delta: 'hm' } });
  expect(p.current(3000).label).toBe('Thinking');
  expect(p.current(2000 + 4 * 60_000).label).toBe('Thinking · nothing new for 4 min, it may be stuck');
  p.feed({ type: 'session.tool.called', created: 3000, data: { input: {} } });
  expect(p.current(900_000).label).not.toContain('stuck');
  p.waitForUser();
  expect(p.current(9_000_000).label).toBe('Waiting for your answer');
});

test('event lines may arrive in any pieces', () => {
  const seen: Json[] = [];
  const parse = sseParser((e) => seen.push(e));
  for (const piece of [': heartbeat\n\nda', 'ta: {"type":"a"}\n', '\ndata: {broken\n\ndata: {"type":"b"}\r\n\n']) parse(piece);
  expect(seen.map((e) => e.type)).toEqual(['a', 'b']);
});

test('stats add up speed, context and the last answer', () => {
  const dir = mkdtempSync(join(tmpdir(), 'nexus-oc-stats-'));
  try {
    const path = join(dir, 'opencode.db');
    const db = new Database(path);
    db.exec(`CREATE TABLE session_v2(id TEXT, cost REAL, time_created INTEGER);
      CREATE TABLE session_message(id TEXT, session_id TEXT, type TEXT, seq INTEGER, time_created INTEGER, data TEXT);
      CREATE TABLE session_part(message_id TEXT, session_id TEXT, type TEXT, data TEXT);`);
    db.query('INSERT INTO session_v2 VALUES(?,0,500)').run(SID);
    const add = (seq: number, type: string, at: number, data: Json) => db.query('INSERT INTO session_message VALUES(?,?,?,?,?,?)').run(`m${seq}`, SID, type, seq, at, JSON.stringify(data));
    const step = (created: number, output: number, ms: number, cached = 0) => ({
      time: { created, firstToken: created + 1000, streamed: created + 1000 + ms, completed: created + 1500 + ms },
      model: { id: 'qwen', providerID: 'local', variant: 'default' }, tokens: { input: 1000, output, reasoning: 0, cache: { read: cached, write: 0 } },
    });
    add(1, 'user', 1000, {});
    add(2, 'assistant', 1100, step(1100, 100, 1000));
    add(3, 'user', 10_000, {});
    add(4, 'assistant', 10_100, step(10_100, 300, 2000, 500));
    add(5, 'assistant', 14_000, step(14_000, 100, 2000, 1500));
    add(6, 'assistant', 18_000, { time: { created: 18_000 }, model: { id: 'qwen', providerID: 'local' } });
    db.query("INSERT INTO session_part VALUES('m4',?,'tool','{}')").run(SID);
    db.close();
    const s = readOpencodeStats(path, SID)!;
    expect(s.model).toBe('local/qwen');
    expect(s.contextTokens).toBe(2600);
    expect(s.total).toEqual({ outputTokens: 500, generateMs: 5000, steps: 3, tokensPerSecond: 100, inputTokens: 3000, cachedTokens: 2000, toolCalls: 1 });
    expect(s.turn).toMatchObject({ outputTokens: 400, steps: 2, tokensPerSecond: 100, startedAt: 10_000, firstTokenMs: 1000 });
    expect(s.turn!.durationMs).toBeUndefined();
    expect(readOpencodeStats(path, 'ses_unknown00')).toBeNull();
    expect(readOpencodeStats(join(dir, 'none.db'), SID)).toBeNull();
  } finally { rmSync(dir, { recursive: true, force: true }); }
  expect(validOpencodeSession('ses_x\' OR 1=1')).toBe(false);
});

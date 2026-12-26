import type { AgentEvent } from '../../../../../packages/rpc-types/src/index';
import { sseParser } from './opencode-progress';

type Json = Record<string, unknown>;
type Delta = Omit<AgentEvent, 'seq' | 'ts'>;
const obj = (v: unknown): Json => (v && typeof v === 'object' && !Array.isArray(v) ? v as Json : {});
const str = (v: unknown): string => (typeof v === 'string' ? v : '');
const list = (v: unknown): Json[] => (Array.isArray(v) ? v.map(obj) : []);

/** OpenCode's HTTP interface, reached through its own CLI (which also knows the login). */
export interface OpencodeClient {
  call(operation: string, params?: Record<string, string>, body?: unknown): Promise<unknown>;
  /** Every event of the server, until the returned function is called. */
  subscribe(onEvent: (event: Json) => void, onEnd: () => void): () => void;
}

export class OpencodeApiError extends Error {
  constructor(message: string, readonly tag = '') { super(message); }
}

export function opencodeCliClient(command: (args: string[]) => string[], cwd: string, env: Record<string, string>): OpencodeClient {
  return {
    async call(operation, params = {}, body) {
      const args = ['api', operation];
      for (const [key, value] of Object.entries(params)) args.push('--param', `${key}=${value}`);
      if (body !== undefined) args.push('-d', JSON.stringify(body));
      const proc = Bun.spawn(command(args), { cwd, env, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe', timeout: 60_000 });
      const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
      let parsed: unknown;
      try { parsed = out.trim() ? JSON.parse(out) : undefined; } catch { /* a plain-text answer */ }
      if (code === 0) return parsed;
      const failure = obj(parsed);
      throw new OpencodeApiError(str(failure.message) || err.trim().slice(0, 400) || `OpenCode did not answer (${operation}).`, str(failure._tag));
    },
    subscribe(onEvent, onEnd) {
      const proc = Bun.spawn(command(['api', 'event.subscribe']), { cwd, env, stdin: 'ignore', stdout: 'pipe', stderr: 'ignore' });
      let open = true;
      const parse = sseParser((event) => { if (open) onEvent(event); });
      void (async () => {
        const decoder = new TextDecoder();
        try { for await (const chunk of proc.stdout) parse(decoder.decode(chunk, { stream: true })); } catch { /* ended below */ }
        if (open) { open = false; onEnd(); }
      })();
      return () => { open = false; try { proc.kill(); } catch { /* already gone */ } };
    },
  };
}

/** One question as the phone draws it. */
export interface OpencodeQuestion {
  key: string;
  question: string;
  header?: string;
  options: { value: string; label: string; description?: string }[];
  multiple?: boolean;
  /** The user may type an answer of their own. */
  custom: boolean;
}

/** The questions in a form, or null when it asks for something the phone cannot show. */
export function questionsFromForm(form: Json): OpencodeQuestion[] | null {
  const questions: OpencodeQuestion[] = [];
  for (const field of list(form.fields)) {
    if (field.hidden === true) continue;
    const type = str(field.type);
    if (!['string', 'multiselect', 'boolean', 'number', 'integer'].includes(type) || !str(field.key)) return null;
    const title = str(field.title), description = str(field.description);
    const options = type === 'boolean'
      ? [{ value: 'true', label: 'Yes' }, { value: 'false', label: 'No' }]
      : list(field.options).map((o) => ({
        value: str(o.value), label: str(o.label) || str(o.value), ...(str(o.description) ? { description: str(o.description) } : {}),
      }));
    questions.push({
      key: str(field.key),
      question: description || title || str(form.title) || 'Question',
      ...(title && description ? { header: title } : {}),
      options,
      ...(type === 'multiselect' ? { multiple: true } : {}),
      custom: type !== 'boolean' && (!options.length || field.custom === true),
    });
  }
  return questions.length ? questions : null;
}

/** The phone's answers as OpenCode expects them; a string says what is wrong. */
export function formAnswer(form: Json, answers: unknown): Json | string {
  const given = obj(answers);
  const answer: Json = {};
  for (const q of questionsFromForm(form) ?? []) {
    const type = str(list(form.fields).find((f) => f.key === q.key)?.type);
    const raw = given[q.key];
    const values = (Array.isArray(raw) ? raw : raw === undefined ? [] : [raw])
      .filter((v): v is string => typeof v === 'string').map((v) => v.trim()).filter(Boolean);
    if (!values.length) return `Answer “${q.header ?? q.question}” first.`;
    if (values.some((v) => v.length > 8000)) return 'That answer is too long.';
    if (!q.custom && values.some((v) => !q.options.some((o) => o.value === v))) return `Pick one of the options for “${q.header ?? q.question}”.`;
    if (type === 'multiselect') { answer[q.key] = values; continue; }
    const value = values[0]!;
    if (type === 'boolean') answer[q.key] = value === 'true';
    else if (type === 'number' || type === 'integer') {
      const n = Number(value);
      if (!Number.isFinite(n) || (type === 'integer' && !Number.isInteger(n))) return `“${q.header ?? q.question}” needs a number.`;
      answer[q.key] = n;
    } else answer[q.key] = value;
  }
  return answer;
}

export interface OpencodeTurnOptions {
  text: string;
  session?: string | null;
  /** The project folder as OpenCode itself sees it. */
  directory: string;
  model?: string;
  variant?: string;
  plan?: boolean;
  imagePaths?: string[];
  /** Approve what OpenCode's own rules leave open, like `run --auto`. */
  autoApprove?: boolean;
}
export interface OpencodeTurnEvents {
  session(id: string): void;
  emit(event: Delta): void;
  /** Every event of this chat, for the live step. */
  observe(event: Json): void;
  ask(formId: string, questions: OpencodeQuestion[]): void;
  /** A question that was answered or withdrawn somewhere else. */
  settled(formId: string, outcome: 'answered' | 'canceled'): void;
  /** The chat went back to work by itself, because a background command finished. */
  resumed(): void;
  end(error?: string): void;
}

/** How long to keep listening for a background command to wake the chat up. */
const BACKGROUND_MS = 2 * 60 * 60 * 1000;

/**
 * One turn of an OpenCode chat through OpenCode's own interface. `opencode run`
 * cancels every question the model asks, so it cannot carry a conversation.
 */
export class OpencodeTurn {
  private unsubscribe: (() => void) | undefined;
  private id: string;
  private family = new Set<string>();
  private running = false;
  private closed = false;
  private sent = false;
  private promptId: Promise<string> | undefined;
  private delivered = new Set<string>();
  private tools = new Map<string, { name: string; input: string; shown: boolean }>();
  /** Characters already shown of each text block, so a repeat never doubles it. */
  private shown = new Map<string, number>();
  private forms = new Map<string, Json>();
  private background = 0;
  private lastError = '';
  private drops = 0;
  private startedAt = Date.now();
  private backgroundTimer: ReturnType<typeof setTimeout> | undefined;

  constructor(private client: OpencodeClient, private opts: OpencodeTurnOptions, private out: OpencodeTurnEvents, private retryMs = 1000) {
    this.id = opts.session ?? '';
    if (this.id) this.family.add(this.id);
  }

  async start(): Promise<void> {
    this.running = true;
    try {
      await this.listen();
      if (this.closed) return;
      await this.prepare();
      if (this.closed) return;
      this.sent = true;
      const files = (this.opts.imagePaths ?? []).map((path) => ({ uri: Bun.pathToFileURL(path).href, name: path.split(/[\\/]/).pop() }));
      this.promptId = this.client.call('session.prompt', { sessionID: this.id }, {
        text: this.opts.text.trim() || 'Please look at the attached image(s).',
        ...(files.length ? { files } : {}),
      }).then((r) => str(obj(obj(r).data).id));
      await this.promptId;
    } catch (error) {
      this.finish(error instanceof OpencodeApiError && error.tag === 'SessionNotFoundError'
        ? 'This chat no longer exists in OpenCode on the PC. Start a new chat.'
        : `OpenCode could not start this message: ${(error as Error).message}`);
    }
  }

  private listen(): Promise<void> {
    return new Promise((resolve, reject) => {
      let connected = false;
      const timer = setTimeout(() => { this.unsubscribe?.(); reject(new Error('it did not start within a minute.')); }, 60_000);
      this.unsubscribe = this.client.subscribe((event) => {
        if (event.type === 'server.connected') { connected = true; clearTimeout(timer); resolve(); return; }
        try { this.onEvent(event); } catch (error) { console.error('[opencode] event ignored:', (error as Error).message); }
      }, () => {
        clearTimeout(timer);
        reject(new Error('its server did not answer.'));
        if (connected && !this.closed && this.sent) void this.reconnect();
      });
    });
  }

  private async prepare(): Promise<void> {
    const slash = (this.opts.model ?? '').indexOf('/');
    const model = slash > 0 ? {
      providerID: this.opts.model!.slice(0, slash), id: this.opts.model!.slice(slash + 1), ...(this.opts.variant ? { variant: this.opts.variant } : {}),
    } : undefined;
    if (!this.id) {
      const created = obj(obj(await this.client.call('session.create', {}, {
        location: { directory: this.opts.directory }, ...(model ? { model } : {}), ...(this.opts.plan ? { agent: 'plan' } : {}),
      })).data);
      this.id = str(created.id);
      if (!this.id) throw new Error('it did not create a chat.');
      this.family.add(this.id);
      this.out.session(this.id);
      return;
    }
    const session = obj(obj(await this.client.call('session.get', { sessionID: this.id })).data);
    const now = obj(session.model);
    if (model && (now.id !== model.id || now.providerID !== model.providerID || (str(now.variant) || 'default') !== (model.variant ?? 'default'))) {
      await this.client.call('session.switchModel', { sessionID: this.id }, { model });
    }
    const plan = this.opts.plan === true;
    if (plan !== (session.agent === 'plan')) {
      await this.client.call('session.switchAgent', { sessionID: this.id }, { agent: plan ? 'plan' : 'build' });
    }
    await this.openForms();
  }

  private async openForms(): Promise<void> {
    const forms = obj(await this.client.call('session.form.list', { sessionID: this.id }));
    for (const form of list(forms.data)) this.onForm(form);
  }

  private onEvent(event: Json): void {
    const data = obj(event.data);
    const type = str(event.type);
    if (type === 'session.created') {
      // A sub-agent's chat: its questions and approvals belong to this turn.
      const info = obj(data.info);
      if (this.family.has(str(data.parentID) || str(info.parentID))) this.family.add(str(data.sessionID) || str(info.id));
      return;
    }
    if (type === 'form.created') { this.onForm(obj(data.form)); return; }
    if (type === 'form.replied' || type === 'form.cancelled') {
      if (this.forms.delete(str(data.id))) this.out.settled(str(data.id), type === 'form.replied' ? 'answered' : 'canceled');
      return;
    }
    const session = str(data.sessionID);
    if (!session || !this.family.has(session)) return;
    if (type === 'permission.asked') { this.onPermission(session, data); return; }
    if (session !== this.id || !this.sent) return;
    this.out.observe(event);
    const block = `${str(data.assistantMessageID)}:${String(data.ordinal ?? 0)}`;
    switch (type) {
      case 'session.inbox.delivered': this.delivered.add(str(data.inboxID)); break;
      case 'session.execution.started':
        if (!this.running) {
          this.running = true;
          this.background = Math.max(0, this.background - 1);
          this.lastError = '';
          this.out.resumed();
        }
        break;
      case 'session.text.delta': this.text(block, str(data.delta)); break;
      case 'session.text.ended': this.text(block, str(data.text).slice(this.shown.get(block) ?? 0)); break;
      case 'session.tool.input.started': this.tools.set(str(data.id), { name: str(data.name) || 'tool', input: '', shown: false }); break;
      case 'session.tool.called': {
        const tool = this.tools.get(str(data.id)) ?? { name: 'tool', input: '', shown: false };
        this.tools.set(str(data.id), tool);
        const input = obj(data.input);
        if (input.background === true) this.background += 1;
        tool.input = JSON.stringify(input, null, 2).slice(0, 4000);
        // A question gets a card of its own, with the answers to tap.
        if (tool.name !== 'question') this.showTool(str(data.id), tool);
        break;
      }
      case 'session.tool.success':
      case 'session.tool.failed': {
        const tool = this.tools.get(str(data.id));
        if (!tool) break;
        const failed = type === 'session.tool.failed';
        if (tool.name === 'question' && !failed) break;
        this.showTool(str(data.id), tool);
        const output = failed ? str(obj(data.error).message) || 'Failed.' : list(data.content).map((c) => str(c.text)).filter(Boolean).join('\n');
        this.out.emit({ kind: 'tool-end', toolName: tool.name, toolOutput: output.slice(0, 4000), refId: str(data.id) });
        this.tools.delete(str(data.id));
        break;
      }
      case 'session.retry.scheduled':
        this.out.emit({ kind: 'status', text: `Trying again (attempt ${String(data.attempt ?? '')}): ${str(obj(data.error).message).slice(0, 300)}` });
        break;
      case 'session.step.failed': this.lastError = str(obj(data.error).message); break;
      case 'session.execution.succeeded': void this.settle(); break;
      case 'session.execution.failed': this.finish(str(obj(data.error).message) || this.lastError || 'OpenCode stopped with an error.'); break;
      case 'session.execution.interrupted':
        if (data.reason === 'superseded') break;
        this.out.emit({ kind: 'status', text: data.reason === 'user' ? 'Stopped on the PC.' : 'OpenCode was closed on the PC while this was running.' });
        this.finish();
        break;
    }
  }

  private text(block: string, text: string): void {
    if (!text) return;
    this.shown.set(block, (this.shown.get(block) ?? 0) + text.length);
    this.out.emit({ kind: 'text-delta', text, refId: block });
  }
  private showTool(id: string, tool: { name: string; input: string; shown: boolean }): void {
    if (tool.shown) return;
    tool.shown = true;
    this.out.emit({ kind: 'tool-start', toolName: tool.name, toolInput: tool.input, refId: id });
  }

  private onForm(form: Json): void {
    const id = str(form.id), session = str(form.sessionID);
    if (!id || !this.family.has(session) || this.forms.has(id)) return;
    const questions = questionsFromForm(form);
    if (!questions) {
      this.out.emit({ kind: 'status', text: `OpenCode asked for something that can only be filled in on the PC (${str(form.title).slice(0, 120) || 'a form'}). It was skipped.` });
      void this.client.call('session.form.cancel', { sessionID: session, formID: id, message: 'The user cannot fill in this form on their phone. Continue without it.' }).catch(() => {});
      return;
    }
    this.forms.set(id, form);
    this.tools.delete(str(obj(obj(form.metadata).tool).id));
    this.out.ask(id, questions);
  }

  private onPermission(session: string, data: Json): void {
    const allow = this.opts.autoApprove === true;
    if (!allow) this.out.emit({ kind: 'status', text: `Not allowed: ${str(data.action) || 'an action'} ${(Array.isArray(data.resources) ? data.resources : []).join(', ').slice(0, 200)}`.trim() });
    void this.client.call('session.permission.reply', { sessionID: session, requestID: str(data.id) },
      allow ? { decision: 'once' } : { decision: 'reject', message: 'The user did not allow this. Continue without it.' })
      .catch((error) => { if (!this.closed) this.out.emit({ kind: 'status', text: `An approval could not be passed to OpenCode: ${(error as Error).message.slice(0, 200)}` }); });
  }

  /** Resolves to a reason when the answer was not accepted; the question then stays open. */
  async answer(formId: string, answers: unknown): Promise<string | undefined> {
    const form = this.forms.get(formId);
    if (!form) return 'This question is already closed.';
    const answer = formAnswer(form, answers);
    if (typeof answer === 'string') return answer;
    // Taken out first: the event that confirms it must not close it a second time.
    this.forms.delete(formId);
    try {
      await this.client.call('session.form.reply', { sessionID: str(form.sessionID), formID: formId }, { answer });
      return undefined;
    } catch (error) {
      const tag = error instanceof OpencodeApiError ? error.tag : '';
      if (tag === 'FormNotFoundError' || tag === 'FormAlreadySettledError') {
        this.out.settled(formId, 'canceled');
        return 'This question is already closed.';
      }
      this.forms.set(formId, form);
      return (error as Error).message;
    }
  }

  skip(formId: string): void {
    const form = this.forms.get(formId);
    if (!form) return;
    this.forms.delete(formId);
    void this.client.call('session.form.cancel', {
      sessionID: str(form.sessionID), formID: formId, message: 'The user skipped this question. Use your best judgment and say what you assumed.',
    }).catch((error) => { if (!this.closed) this.out.emit({ kind: 'status', text: `OpenCode did not take the skip: ${(error as Error).message.slice(0, 200)}` }); });
  }

  /** The work succeeded; it is this message's end only once the message was picked up. */
  private async settle(): Promise<void> {
    const id = await this.promptId?.catch(() => '');
    if (id && !this.delivered.has(id)) return;
    this.finish();
  }

  private finish(error?: string): void {
    if (!this.running || this.closed) return;
    this.running = false;
    this.forms.clear();
    if (error === undefined && this.background > 0) {
      clearTimeout(this.backgroundTimer);
      this.backgroundTimer = setTimeout(() => this.close(), BACKGROUND_MS);
      this.backgroundTimer.unref?.();
    } else this.close();
    this.out.end(error);
  }

  /** The event stream broke off. Pick it up again and catch up on what was missed. */
  private async reconnect(): Promise<void> {
    if (!this.running) { this.close(); return; }
    this.drops += 1;
    if (this.drops > 5) { this.finish('The connection to OpenCode on the PC keeps breaking off. The chat may still be running there.'); return; }
    await Bun.sleep(this.retryMs);
    if (this.closed) return;
    try {
      await this.listen();
      const active = obj(obj(await this.client.call('session.active')).data);
      const messages = list(obj(await this.client.call('session.message.list', { sessionID: this.id, order: 'desc', limit: '20' })).data).reverse();
      if (this.closed || !this.running) return;
      for (const message of messages) {
        if (message.type !== 'assistant' || Number(obj(message.time).created ?? 0) < this.startedAt) continue;
        let ordinal = 0;
        for (const part of list(message.content)) {
          if (part.type !== 'text') continue;
          const block = `${str(message.id)}:${ordinal++}`;
          this.text(block, str(part.text).slice(this.shown.get(block) ?? 0));
        }
      }
      if (active[this.id]) { await this.openForms(); this.drops = 0; return; }
      const last = messages.at(-1);
      if (last?.type === 'idle' ? last.outcome === 'succeeded' : obj(last).finish === 'stop') this.finish();
      else this.finish('OpenCode stopped on the PC before it was done. Send a message to continue.');
    } catch {
      // The listener's own end starts the next try; an API failure needs a nudge.
      this.unsubscribe?.();
      void this.reconnect();
    }
  }

  /** Stop the work, and with it this turn. Resolves once OpenCode has let go of the chat. */
  async stop(): Promise<void> {
    const running = this.running && !this.closed;
    this.close();
    if (!running || !this.sent) return;
    // The message may still be on its way; interrupting before it lands would not stop it.
    await this.promptId?.catch(() => {});
    await this.client.call('session.interrupt', { sessionID: this.id }).catch(() => {});
  }
  private close(): void {
    this.closed = true;
    this.running = false;
    clearTimeout(this.backgroundTimer);
    this.unsubscribe?.();
  }
}

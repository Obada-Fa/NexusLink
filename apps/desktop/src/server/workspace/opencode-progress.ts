import { describeTool } from '../../../../../packages/chat-core/src/providers/live';
import type { AgentProgress } from '../../../../../packages/rpc-types/src/index';

type Json = Record<string, unknown>;
const obj = (v: unknown): Json => (v && typeof v === 'object' && !Array.isArray(v) ? v as Json : {});
const str = (v: unknown): string => (typeof v === 'string' ? v : '');
const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);

/** "Writing game.js": the file a tool call names, readable before the call is complete. */
function preparing(tool: string, input: string): string {
  const path = /"(?:filePath|file_path|path)"\s*:\s*"((?:[^"\\]|\\.)+)"/.exec(input)?.[1];
  const file = path?.split(/[\\/]+/).filter(Boolean).pop()?.slice(0, 80);
  if (/write|edit|patch/i.test(tool)) return file ? `Writing ${file}` : 'Writing a file';
  if (/shell|bash|command/i.test(tool)) return 'Preparing a command';
  return `Preparing ${tool || 'a tool'}`;
}

/** Reading a long chat can take a minute or two; longer silence is worth saying. */
const QUIET_MINUTES = 3;

/**
 * What an OpenCode turn is doing, from its server's event stream. The chat only
 * gets finished tool calls, so minutes of thinking or writing one long file would
 * otherwise look like nothing is happening.
 */
export class OpencodeProgress {
  private phase: AgentProgress['phase'] = 'waiting';
  private label = 'Reading the chat';
  /** The chat list's activity word for this step. */
  activity = 'thinking';
  private since: number;
  private generatingSince: number | undefined;
  private lastDelta: number | undefined;
  private chars = 0;
  /** Recalibrated from each finished step's real token count. */
  private charsPerToken = 3.6;
  private toolName = '';
  private toolInput = '';

  /** The last sign of life from this turn. */
  private lastEvent: number;
  /** The chat a one-at-a-time local model is still busy with, when it is not this one. */
  queuedBehind: string | undefined;

  constructor(startedAt: number) { this.since = startedAt; this.lastEvent = startedAt; }

  /** Whether the model itself is busy with this turn, or due to be. */
  get usesModel(): boolean { return this.phase !== 'tool' && this.activity !== 'waiting'; }
  /** Nothing has come back for the current request yet. */
  get unanswered(): boolean { return this.phase === 'waiting' && this.activity !== 'waiting'; }
  get waitingSince(): number { return this.since; }

  /** Returns true when there is something new to show. Events must be this session's. */
  feed(event: Json): boolean {
    const data = obj(event.data);
    const at = num(event.created) ?? Date.now();
    this.lastEvent = Math.max(this.lastEvent, at);
    switch (event.type) {
      case 'session.step.started':
        this.chars = 0;
        this.generatingSince = undefined;
        this.lastDelta = undefined;
        return this.show('waiting', 'Reading the chat', at);
      case 'session.step.first-token':
        this.generatingSince = at;
        return false;
      case 'session.reasoning.started': return this.show('thinking', 'Thinking', at);
      case 'session.reasoning.delta': return this.grow(data, at) && this.show('thinking', 'Thinking', at);
      case 'session.text.started': return this.show('writing', 'Writing the answer', at);
      case 'session.text.delta': return this.grow(data, at) && this.show('writing', 'Writing the answer', at);
      case 'session.tool.input.started':
        this.toolName = str(data.name);
        this.toolInput = '';
        return this.show('writing', preparing(this.toolName, ''), at);
      case 'session.tool.input.delta':
        // The path comes first; the file's content behind it is not needed.
        if (this.toolInput.length < 2000) this.toolInput += str(data.delta).slice(0, 2000);
        return this.grow(data, at) && this.show('writing', preparing(this.toolName, this.toolInput), at);
      case 'session.tool.called': {
        const tool = describeTool(this.toolName || 'tool', JSON.stringify(data.input ?? {}));
        return this.show('tool', tool.step, at, tool.activity);
      }
      case 'session.tool.success':
      case 'session.tool.failed': return this.show('waiting', 'Reading the result', at);
      case 'session.step.ended': {
        const output = num(obj(data.tokens).output);
        if (output && output > 50 && this.chars > 200) this.charsPerToken = Math.min(8, Math.max(1.5, this.chars / output));
        return false;
      }
      default: return false;
    }
  }

  private grow(data: Json, at: number): boolean {
    const text = str(data.delta);
    if (!text) return false;
    this.chars += text.length;
    this.lastDelta = at;
    this.generatingSince ??= at;
    return true;
  }
  private show(phase: AgentProgress['phase'], label: string, at: number, activity?: string): boolean {
    this.activity = activity ?? (phase !== 'writing' ? 'thinking' : label === 'Writing the answer' ? 'responding' : 'editing');
    if (phase !== this.phase || label !== this.label) {
      // Learning the file name mid-write is still the same step.
      if (!(phase === 'writing' && this.phase === 'writing' && this.label.startsWith('Writing a file'))) this.since = at;
      this.phase = phase;
      this.label = label;
    }
    return true;
  }

  waitForUser(): void { this.show('waiting', 'Waiting for your answer', Date.now(), 'waiting'); }

  current(now = Date.now()): AgentProgress {
    const live: AgentProgress = { phase: this.phase, label: this.label, since: this.since };
    if (this.unanswered && this.queuedBehind) live.label = `In line: the model is busy with “${this.queuedBehind}”`;
    else if (this.usesModel) {
      const quiet = Math.floor((now - this.lastEvent) / 60_000);
      if (quiet >= QUIET_MINUTES) {
        live.label += ` · nothing new for ${quiet} min, it may be stuck`;
        return live;
      }
    }
    if (this.chars && (this.phase === 'thinking' || this.phase === 'writing')) {
      live.tokens = Math.round(this.chars / this.charsPerToken);
      const seconds = ((this.lastDelta ?? 0) - (this.generatingSince ?? 0)) / 1000;
      if (seconds >= 1) live.tokensPerSecond = Math.round((live.tokens / seconds) * 10) / 10;
    }
    return live;
  }
}

/** Splits an SSE byte stream's text into parsed `data:` objects. */
export function sseParser(onEvent: (event: Json) => void): (chunk: string) => void {
  let buffer = '';
  return (chunk) => {
    buffer += chunk;
    let end: number;
    while ((end = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, end).trimEnd();
      buffer = buffer.slice(end + 1);
      if (!line.startsWith('data:')) continue;
      try { onEvent(obj(JSON.parse(line.slice(5)))); } catch { /* a broken event is not worth a turn */ }
    }
    if (buffer.length > 4_000_000) buffer = '';
  };
}

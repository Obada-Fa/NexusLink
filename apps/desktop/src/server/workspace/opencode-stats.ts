import { Database } from 'bun:sqlite';
import type { OpencodeStats, OpencodeSpeed } from '../../../../../packages/rpc-types/src/index';

/** OpenCode's own id shape; anything else never reaches the database. */
export const validOpencodeSession = (id: unknown): id is string => typeof id === 'string' && /^ses_[A-Za-z0-9]{8,64}$/.test(id);

interface Step {
  seq: number; type: string; created: number | null; first: number | null; streamed: number | null; completed: number | null;
  provider: string | null; model: string | null; variant: string | null;
  input: number | null; output: number | null; reasoning: number | null; cached: number | null; written: number | null;
}

/** Tokens and generation speed over [steps]. Prompt reading is not generation. */
function speed(steps: Step[]): OpencodeSpeed {
  let outputTokens = 0, timedTokens = 0, generateMs = 0;
  for (const s of steps) {
    const tokens = (s.output ?? 0) + (s.reasoning ?? 0);
    outputTokens += tokens;
    const ms = s.first !== null && s.streamed !== null ? s.streamed - s.first : 0;
    if (ms > 0 && tokens > 0) { timedTokens += tokens; generateMs += ms; }
  }
  return {
    outputTokens, generateMs, steps: steps.length,
    ...(generateMs >= 100 ? { tokensPerSecond: Math.round((timedTokens / generateMs) * 10_000) / 10 } : {}),
  };
}

/** Numbers OpenCode recorded for one chat, or null when it has none (v1 data, unknown chat). */
export function readOpencodeStats(dbPath: string, sessionId: string): OpencodeStats | null {
  let db: Database;
  try { db = new Database(dbPath, { readonly: true, create: false }); } catch { return null; }
  try {
    db.exec('PRAGMA busy_timeout=1000');
    if (!db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='session_v2'").get()) return null;
    const session = db.query('SELECT cost,time_created FROM session_v2 WHERE id=?').get(sessionId) as { cost: number | null; time_created: number } | null;
    if (!session) return null;
    const at = (path: string) => `json_extract(data,'$.${path}')`;
    const rows = db.query(`SELECT seq,type,time_created AS created,${at('time.firstToken')} AS first,${at('time.streamed')} AS streamed,${at('time.completed')} AS completed,
      ${at('model.providerID')} AS provider,${at('model.id')} AS model,${at('model.variant')} AS variant,
      ${at('tokens.input')} AS input,${at('tokens.output')} AS output,${at('tokens.reasoning')} AS reasoning,${at('tokens.cache.read')} AS cached,${at('tokens.cache.write')} AS written
      FROM session_message WHERE session_id=? AND type IN ('user','assistant') ORDER BY seq`).all(sessionId) as Step[];
    const tools = db.query("SELECT COUNT(*) AS n FROM session_part WHERE session_id=? AND type='tool'").get(sessionId) as { n: number };
    const steps = rows.filter((r) => r.type === 'assistant');
    const asked = rows.findLast((r) => r.type === 'user');
    const turn = asked ? steps.filter((s) => s.seq > asked.seq) : [];
    const counted = steps.filter((s) => s.output !== null);
    const last = counted.at(-1);
    const sum = (key: 'input' | 'cached') => counted.reduce((n, s) => n + (s[key] ?? 0), 0);
    const stats: OpencodeStats = {
      total: { ...speed(counted), inputTokens: sum('input'), cachedTokens: sum('cached'), toolCalls: tools.n },
      cost: session.cost ?? 0,
      createdAt: session.time_created,
    };
    const model = steps.at(-1);
    if (model?.model) {
      stats.model = `${model.provider}/${model.model}`;
      if (model.variant && model.variant !== 'default') stats.variant = model.variant;
    }
    if (last) stats.contextTokens = (last.input ?? 0) + (last.cached ?? 0) + (last.written ?? 0) + (last.output ?? 0) + (last.reasoning ?? 0);
    if (asked && turn.length) {
      const end = turn.at(-1)!.completed;
      const first = turn[0]!;
      stats.turn = {
        ...speed(turn.filter((s) => s.output !== null)),
        startedAt: asked.created ?? 0,
        ...(end !== null && asked.created !== null ? { durationMs: end - asked.created } : {}),
        ...(first.first !== null && first.created !== null ? { firstTokenMs: first.first - first.created } : {}),
      };
    }
    return stats;
  } catch { return null; } finally { db.close(); }
}

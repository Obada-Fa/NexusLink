import { sessionActivity } from '../workspace/session-activity';
import { OpencodeProgress } from '../workspace/opencode-progress';
import { OpencodeTurn, opencodeCliClient } from '../workspace/opencode-turn';
import type { OpencodeQuestion } from '../workspace/opencode-turn';
import { readOpencodeStats, validOpencodeSession } from '../workspace/opencode-stats';
import { persistAgent, loadedAgentRows } from '../workspace/agent-store';
import { CodexAppServer } from '../../../../../packages/chat-core/src/providers/codex';
import { clip, describeTool } from '../../../../../packages/chat-core/src/providers/live';
import { roots as providerRoots } from '../../../../../packages/chat-core/src/paths';
import type { ChatLive } from '../../../../../packages/rpc-types/src/chat';
import type { OpencodeStats } from '../../../../../packages/rpc-types/src/index';
// Agent gateway: run AI coding agents (Claude Code, Cursor CLI, OpenCode,
// Antigravity) on the host and expose them to the phone as chat sessions with a
// normalized event stream — the phone renders a native chat UI, never a terminal.
//
// Each CLI gets an adapter that translates its stream-json output into
// AgentEvent records. Events are buffered per session (so a reconnecting
// phone can replay history via agent.history) and pushed live as
// `agent-event` WebSocket messages.

import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, delimiter, isAbsolute, join, resolve, sep } from 'node:path';
import type {
  AgentCapabilities,
  AgentEvent,
  AgentHostChat,
  AgentImageAttachment,
  AgentInfo,
  AgentMode,
  AgentModelOption,
  AgentSessionInfo,
  WsMessage,
} from '@nexuslink/rpc-types';
import {
  agyProjectIdForCwd,
  clipTitle,
  getAgyChatTitle,
  listAgyHostChats,
  listCodexHostChats,
  listClaudeHostChats,
  listCursorCliHostChats,
  listCursorIdeHostChats,
  listOpencodeHostChats,
  loadHostChatHistory,
  normalizeHostChat,
  type HostChatDelta,
} from './host-chats';
import { hasActivePushSessions, sendAgentPushNotification } from './push';

type SpawnOpts = Parameters<typeof Bun.spawn>[1];
type Proc = ReturnType<typeof Bun.spawn>;

const HISTORY_CAP = 1000;

type BroadcastFn = (msg: WsMessage) => void;
let broadcast: BroadcastFn = () => {};

export function setAgentBroadcast(fn: BroadcastFn): void {
  broadcast = fn ?? (() => {});
}

// ---------------------------------------------------------------------------
// Agent catalog
// ---------------------------------------------------------------------------

export interface AgentPromptOpts {
  model?: string;
  mode?: AgentMode;
  thinking?: string;
  images?: AgentImageAttachment[];
}

interface AdapterPromptOpts {
  permissionMode?: AgentSessionInfo['permissionMode'];
  model?: string;
  mode?: AgentMode;
  thinking?: string;
  imagePaths?: string[];
  images?: { name: string; mime: string; data: string }[];
}

interface AgentDef {
  id: string;
  name: string;
  bin?: string;
  /** Listed only on a PC that has it, instead of showing as "not installed". */
  optional?: boolean;
  capabilities: AgentCapabilities;
  makeAdapter(session: AgentSession): AgentAdapter;
}

/** Extra dirs GUI/systemd launches often omit from PATH. */
function extraBinDirs(): string[] {
  const home = homedir();
  const local = process.env.LOCALAPPDATA || join(home, 'AppData', 'Local');
  const roaming = process.env.APPDATA || join(home, 'AppData', 'Roaming');
  const dirs = [
    join(home, '.local', 'bin'),
    join(home, '.opencode', 'bin'),
    join(home, '.cursor', 'bin'),
    join(home, '.gemini', 'antigravity-cli'),
    join(home, '.gemini', 'antigravity', 'bin'),
    join(home, '.gemini', 'antigravity'),
    join(local, 'agy', 'bin'),
    join(home, 'bin'),
    join(local, 'Programs', 'cursor', 'resources', 'app', 'bin'),
    join(roaming, 'npm'),
    join(home, 'AppData', 'Roaming', 'npm'),
    '/usr/local/bin',
    '/usr/bin',
    ...cursorAgentInstallDirs(roaming),
  ];
  return dirs;
}

/** Cursor ships cursor-agent.cmd under AppData, not always on PATH. */
function cursorAgentInstallDirs(roaming: string): string[] {
  const versions = join(
    roaming,
    'Cursor',
    'User',
    'globalStorage',
    'anysphere.cursor-agent-worker',
    'agent-cli',
    '.local',
    'share',
    'cursor-agent',
    'versions',
  );
  if (!existsSync(versions)) return [];
  try {
    return readdirSync(versions)
      .sort()
      .reverse()
      .map((v) => join(versions, v))
      .filter((dir) =>
        existsSync(join(dir, 'cursor-agent.cmd')) ||
        existsSync(join(dir, 'cursor-agent.exe')) ||
        existsSync(join(dir, 'cursor-agent')),
      );
  } catch {
    return [];
  }
}

const WIN_EXTS = ['', '.cmd', '.exe', '.bat', '.ps1'];

export function resolveBin(bin: string): string | null {
  if (!bin) return null;
  if (bin.includes('/') || bin.includes('\\')) {
    return existsSync(bin) ? bin : null;
  }
  const exts = process.platform === 'win32' ? WIN_EXTS : [''];
  const seen = new Set<string>();
  for (const dir of [...(process.env.PATH ?? '').split(delimiter), ...extraBinDirs()]) {
    if (!dir || seen.has(dir)) continue;
    seen.add(dir);
    for (const ext of exts) {
      const p = join(dir, `${bin}${ext}`);
      if (existsSync(p)) return p;
    }
  }
  return null;
}

/** .cmd/.bat need cmd.exe on Windows or Bun's uv_spawn returns ENOENT. */
export function spawnArgv(argv: string[]): string[] {
  if (process.platform !== 'win32' || argv.length === 0) return argv;
  const bin = argv[0]!;
  const rest = argv.slice(1);
  if (/\.(cmd|bat)$/i.test(bin)) return ['cmd.exe', '/d', '/s', '/c', bin, ...rest];
  if (/\.ps1$/i.test(bin)) {
    return ['powershell.exe', '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', bin, ...rest];
  }
  return argv;
}

function which(bin: string): string | null {
  return resolveBin(bin);
}

const MAX_IMAGES = 4;
const MAX_IMAGE_BYTES = 4 * 1024 * 1024;

/** Fallback when `cursor-agent models` cannot run — ids must be valid CLI model slugs. */
const CURSOR_MODELS: AgentModelOption[] = [
  { id: 'auto', name: 'Auto', supportsEffort: false },
  { id: 'composer-2.5', name: 'Composer 2.5', supportsEffort: true },
  { id: 'gpt-5.3-codex', name: 'GPT-5.3 Codex', supportsEffort: true },
  { id: 'cursor-grok-4.6-medium', name: 'Grok 4.6', supportsEffort: true },
  { id: 'claude-opus-5-medium', name: 'Opus 5', supportsEffort: true },
  { id: 'claude-sonnet-5-thinking-medium', name: 'Sonnet 5', supportsEffort: true },
  { id: 'gpt-5.6-sol-medium', name: 'GPT-5.6', supportsEffort: true },
];

const OPENCODE_MODELS: AgentModelOption[] = [
  { id: 'opencode/deepseek-v4-flash-free', name: 'DeepSeek V4 Flash', supportsEffort: true },
  { id: 'opencode/mimo-v2.5-free', name: 'MiMo 2.5', supportsEffort: true },
  { id: 'opencode/big-pickle', name: 'Big Pickle', supportsEffort: true },
  { id: 'opencode/hy3-free', name: 'HY3', supportsEffort: true },
  { id: 'opencode/laguna-s-2.1-free', name: 'Laguna S 2.1', supportsEffort: true },
  { id: 'opencode/nemotron-3-ultra-free', name: 'Nemotron 3 Ultra', supportsEffort: true },
  { id: 'opencode/nemotron-3.5-lightning-free', name: 'Nemotron 3.5 Lightning', supportsEffort: true },
];

const ANTIGRAVITY_MODELS: AgentModelOption[] = [
  { id: 'gemini-3.7-flash', name: 'Gemini 3.7 Flash', supportsEffort: true },
  { id: 'gemini-3.1-pro', name: 'Gemini 3.1 Pro', supportsEffort: true },
  { id: 'claude-sonnet-4-6', name: 'Sonnet 4.6', supportsEffort: false },
  { id: 'claude-opus-4-6', name: 'Opus 4.6', supportsEffort: false },
  { id: 'gpt-oss-120b', name: 'GPT-OSS 120B', supportsEffort: false },
];


/** Fallback when app-server `model/list` cannot run — ids must be valid CLI model slugs. */
const CODEX_MODELS: AgentModelOption[] = [
  { id: 'gpt-6.1-sol', name: 'GPT-6.1-Sol', supportsEffort: true },
  { id: 'gpt-6-astra', name: 'GPT-6-Astra', supportsEffort: true },
  { id: 'gpt-6.1-terra', name: 'GPT-6.1 Terra', supportsEffort: true },
  { id: 'gpt-6-sol', name: 'GPT-6-Sol', supportsEffort: true },
  { id: 'gpt-6-luna', name: 'GPT-6-Luna', supportsEffort: true },
  { id: 'gpt-5.6-sol', name: 'GPT-5.6-Sol', supportsEffort: true },
  { id: 'gpt-5.6-terra', name: 'GPT-5.6-Terra', supportsEffort: true },
  { id: 'gpt-5.6-luna', name: 'GPT-5.6-Luna', supportsEffort: true },
];

const CLAUDE_MODELS: AgentModelOption[] = [
  { id: 'default', name: 'Default', supportsEffort: true },
  { id: 'sonnet', name: 'Sonnet', supportsEffort: true },
  { id: 'opus', name: 'Opus', supportsEffort: true },
  { id: 'haiku', name: 'Haiku', supportsEffort: true },
];

const AGENT_DEFS: AgentDef[] = [
  {
    id: 'codex',
    name: 'Codex',
    bin: 'codex',
    capabilities: {
      modes: ['agent', 'plan'],
      thinkingLevels: ['low', 'medium', 'high'],
      models: CODEX_MODELS,
      images: true,
    },
    makeAdapter: (s) => new CodexAppServerAdapter(s),
  },

  {
    id: 'claude',
    name: 'Claude',
    bin: 'claude',
    capabilities: {
      modes: ['agent', 'plan'],
      thinkingLevels: ['low', 'medium', 'high'],
      models: CLAUDE_MODELS,
      images: true,
    },
    makeAdapter: (s) => new ClaudeAdapter(s),
  },
  {
    id: 'cursor',
    name: 'Cursor CLI',
    bin: 'cursor-agent',
    capabilities: {
      modes: ['agent', 'plan', 'ask'],
      thinkingLevels: ['low', 'medium', 'high', 'extra-high', 'max'],
      models: CURSOR_MODELS,
      images: true,
    },
    makeAdapter: (s) => new CursorAdapter(s),
  },
  {
    id: 'opencode',
    name: 'OpenCode',
    bin: 'opencode',
    capabilities: {
      modes: ['agent', 'plan'],
      thinkingLevels: ['minimal', 'low', 'medium', 'high', 'max'],
      models: OPENCODE_MODELS,
      images: true,
    },
    makeAdapter: (s) => new OpenCodeAdapter(s),
  },
  {
    // OpenCode with the local Qwen inside a Docker container that only sees the
    // chat's folder. `qwen-box` takes the same arguments as `opencode`.
    id: 'qwen-box',
    name: 'Qwen Docker',
    bin: 'qwen-box',
    optional: true,
    capabilities: {
      modes: ['agent', 'plan'],
      thinkingLevels: ['low', 'medium', 'extra-high'],
      models: [],
      images: false,
    },
    makeAdapter: (s) => new OpenCodeAdapter(s, 'qwen-box'),
  },
  {
    id: 'antigravity',
    name: 'Antigravity',
    bin: 'agy',
    capabilities: {
      modes: ['agent', 'plan'],
      thinkingLevels: ['low', 'medium', 'high'],
      models: ANTIGRAVITY_MODELS,
      images: true,
    },
    makeAdapter: (s) => new AntigravityAdapter(s),
  },
  {
    id: 'mock',
    name: 'Demo Agent',
    capabilities: {
      modes: ['agent', 'plan', 'ask'],
      thinkingLevels: ['low', 'medium', 'high', 'extra-high'],
      models: [
        { id: 'demo', name: 'Demo' },
        { id: 'composer-2', name: 'Composer' },
      ],
      images: true,
    },
    makeAdapter: (s) => new MockAdapter(s),
  },
];

// Supported agents have unified client-side brand marks rather than scraping
// arbitrary and inconsistent desktop theme icons from the host PC.
export const AGENT_ICON_NAMES: Record<string, string[]> = {};

export async function resolveAgentIcon(_agentId: string): Promise<string | undefined> {
  return undefined;
}

export function getCachedAgentIcon(_agentId: string): string | undefined {
  return undefined;
}

export function listAgents(): AgentInfo[] {
  return AGENT_DEFS.filter((d) => !d.optional || !d.bin || which(d.bin)).map((d) => {
    const catalog = listAgentModels(d.id);
    const models = withModelThinkingLevels(d.id, collapseModelFamilies(catalog).map((m) => ({
      ...m,
      supportsEffort: m.supportsEffort ?? isModelEffortSupported(d.id, m.id),
    })));
    const bin = d.bin ? which(d.bin) : null;
    return {
      id: d.id,
      name: d.name,
      icon: getCachedAgentIcon(d.id),
      available: bin !== null || !d.bin,
      capabilities: {
        ...d.capabilities,
        models,
        approvalMode: getAgentApprovalMode(d.id),
        // Include Go plan status for OpenCode so the phone can show a badge.
        // Uses cached value (populated during warm-up) — no extra blocking call.
        ...(d.id === 'opencode' && bin
          ? { plan: fetchOpencodeGoStatus(bin) }
          : {}),
      },
    };
  });
}

/**
 * What each Claude shorthand (`opus`, `default`, ...) ran as, from the CLI's
 * init message. The shorthand follows new releases; this only labels it.
 */
const claudeResolvedModels = new Map<string, string>();

export function noteClaudeModel(alias: string | undefined, resolved: unknown): void {
  if (typeof resolved !== 'string' || !resolved.trim()) return;
  claudeResolvedModels.set(alias && alias.trim() ? alias : 'default', resolved.trim());
}

/** `claude-opus-5-5[1m]` → `Opus 5.5 (1M)`; `claude-haiku-4-5-20251001` → `Haiku 4.5`. */
export function claudeModelLabel(id: string): string {
  const long = /\[1m\]$/i.test(id);
  const parts = id.replace(/\[[^\]]*\]$/, '').replace(/^claude-/, '').split('-').filter((p) => !/^\d{8}$/.test(p));
  const family = parts.find((p) => /^[a-z]+$/i.test(p));
  const version = parts.filter((p) => /^\d+$/.test(p)).join('.');
  if (!family) return id;
  const name = family[0].toUpperCase() + family.slice(1) + (version ? ` ${version}` : '');
  return long ? `${name} (1M)` : name;
}

function withClaudeVersions(models: AgentModelOption[]): AgentModelOption[] {
  return models.map((m) => {
    const resolved = claudeResolvedModels.get(m.id);
    if (!resolved) return m;
    const label = claudeModelLabel(resolved);
    return { ...m, name: m.id === 'default' ? `Default (${label})` : label };
  });
}

const modelCache = new Map<string, AgentModelOption[]>();
const modelCacheLive = new Map<string, boolean>();
const modelCacheTime = new Map<string, number>(); // epoch ms when last fetched

const MODEL_CACHE_TTL_MS = 5 * 60 * 1000; // 5 minutes

// OpenCode Go plan status cache
const ocPlanCache = new Map<string, 'go' | 'byok' | 'unknown'>(); // keyed by bin path
const ocPlanCacheTime = new Map<string, number>();

const MODEL_VARIANT_SUFFIX =
  /-(?:low|medium|high|xhigh|max)(?:-fast)?$/i;

/** Parse `opencode models` / `cursor-agent models` stdout into picker rows. */
export function parseAgentModelList(text: string): AgentModelOption[] {
  const out: AgentModelOption[] = [];
  const seen = new Set<string>();
  for (const raw of text.split(/\r?\n/)) {
    const t = raw.replace(/\x1b\[[0-9;]*m/g, '').trim();
    if (!t) continue;
    const lower = t.toLowerCase();
    if (
      lower.startsWith('available') ||
      lower.startsWith('error') ||
      lower.startsWith('usage:') ||
      lower.startsWith('options:')
    ) {
      continue;
    }
    let id = '';
    let name = '';
    const tab = t.indexOf('\t');
    const dash = t.indexOf(' - ');
    if (tab > 0) {
      id = t.slice(0, tab).trim();
      name = t.slice(tab + 1).trim();
    } else if (dash > 0) {
      id = t.slice(0, dash).trim();
      name = t.slice(dash + 3).trim().replace(/\s*\(current.*\)$/i, '').trim();
    } else {
      id = t.split(/\s+/)[0] ?? '';
      name = id.includes('/') ? (id.split('/').pop() ?? id) : id;
    }
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push({ id, name });
  }
  return out;
}

export function matchAgentModel(
  query: string,
  models: AgentModelOption[],
): AgentModelOption | undefined {
  const tokens = query.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
  const q = tokens.join('');
  if (!q) return undefined;
  let best: AgentModelOption | undefined;
  let bestScore = 0;
  for (const m of models) {
    const id = m.id.toLowerCase().replace(/[^a-z0-9]/g, '');
    const name = m.name.toLowerCase().replace(/[^a-z0-9]/g, '');
    let score = 0;
    if (id === q || name === q) score = 100;
    else if (id.endsWith(q) || name.endsWith(q)) score = 90;
    else if (id.includes(q) || name.includes(q)) score = 80;
    else if (tokens.every((t) => id.includes(t) || name.includes(t))) score = 70;
    if (score > bestScore) {
      bestScore = score;
      best = m;
    }
  }
  return best;
}

/** Strip thinking / effort suffixes so the phone can pick a family, not 40 variants. */
export function modelFamilyId(id: string): string {
  return id
    .replace(/-thinking(?=-|$)/gi, '')
    .replace(/-(low|medium|high|xhigh|max)(-fast)?$/i, '')
    .replace(/-fast$/i, '')
    .replace(/-+$/g, '');
}

export function collapseModelFamilies(models: AgentModelOption[]): AgentModelOption[] {
  const seen = new Set<string>();
  const out: AgentModelOption[] = [];
  for (const m of models) {
    const fam = modelFamilyId(m.id);
    if (!fam || seen.has(fam)) continue;
    seen.add(fam);
    const name = m.name
      .replace(/\s*\((High|Medium|Low|Extra High|Max|Thinking).*?\)/gi, '')
      .replace(/\s+Thinking\s*$/i, '')
      .replace(/\s*\(current.*\)$/i, '')
      .trim();
    out.push({ id: fam, name: name || fam });
  }
  return out;
}

function thinkingSuffixes(thinking?: string): string[] {
  const t = (thinking || 'medium').toLowerCase();
  if (t === 'minimal' || t === 'low') return ['low'];
  if (t === 'extra-high' || t === 'xhigh') return ['xhigh', 'extra-high', 'max', 'high'];
  if (t === 'max') return ['max', 'xhigh', 'high'];
  if (t === 'high') return ['high', 'thinking'];
  return ['medium'];
}

function variantScore(id: string, thinking?: string): number {
  const lower = id.toLowerCase();
  const t = (thinking || 'medium').toLowerCase();
  const isDefault = t === 'medium' || t === '' || t === 'none' || t === 'off';
  if (isDefault) {
    let s = 0;
    if (/-thinking(?=-|$)/.test(lower) || /-(low|high|xhigh|max)(-fast)?$/.test(lower)) s -= 10;
    if (lower.endsWith('-medium')) s += 15;
    if (lower.includes('-fast')) s -= 5;
    return s;
  }
  let s = 0;
  const suffixes = thinkingSuffixes(thinking);
  for (let i = 0; i < suffixes.length; i++) {
    const suf = suffixes[i]!;
    if (lower.includes(`thinking-${suf}`)) s += 40 - i * 5;
    else if (lower.endsWith(`-${suf}`) || lower.includes(`-${suf}-`)) s += 30 - i * 5;
    else if (suf === 'thinking' && /-thinking(?=-|$)/.test(lower)) s += 20;
  }
  if (lower.includes('-fast')) s -= 5;
  return s;
}

/** Resolve a family id + thinking chip to a concrete CLI model id. */
export function pickModelVariant(
  model: string | undefined,
  thinking: string | undefined,
  catalog: AgentModelOption[],
): string | undefined {
  const m = (model || '').trim();
  if (!m || m === 'auto' || m === 'default') return m || undefined;
  if (!catalog.length) return m;
  const fam = modelFamilyId(m);
  const family = catalog.filter((x) => modelFamilyId(x.id) === fam || x.id === m);
  if (!family.length) return m;
  const suffixed = family.filter(
    (x) => x.id !== fam && (MODEL_VARIANT_SUFFIX.test(x.id) || /-thinking/i.test(x.id)),
  );
  const pool = suffixed.length ? suffixed : family;
  let best = pool[0]!;
  let bestScore = variantScore(best.id, thinking);
  for (const c of pool.slice(1)) {
    const score = variantScore(c.id, thinking);
    if (score > bestScore) {
      bestScore = score;
      best = c;
    }
  }
  return best.id;
}

/**
 * Run a short catalog command off the RPC thread. Output is only ever read
 * from cache by agent.list / agent.listModels, so a slow or offline CLI can
 * never block the host.
 */
async function runCatalogCommand(argv: string[], timeoutMs: number): Promise<string> {
  const proc = Bun.spawn(spawnArgv(argv), {
    stdin: 'ignore',
    stdout: 'pipe',
    stderr: 'ignore',
    env: process.env as Record<string, string>,
  } as unknown as SpawnOpts);
  const timer = setTimeout(() => { try { proc.kill(); } catch { /* exited */ } }, timeoutMs);
  try {
    const [text] = await Promise.all([new Response(proc.stdout as ReadableStream).text(), proc.exited]);
    return text;
  } finally {
    clearTimeout(timer);
  }
}

async function fetchCodexModels(bin: string): Promise<AgentModelOption[]> {
  const server = new CodexAppServer({});
  try {
    await server.initialize(bin);
    return await server.models();
  } finally {
    server.close();
  }
}

const catalogRefreshes = new Map<string, Promise<void>>();

/**
 * OpenCode Go plan status from `opencode auth list`, cached. Returns the cached
 * value immediately and refreshes in the background when stale.
 */
export function fetchOpencodeGoStatus(bin: string): 'go' | 'byok' | 'unknown' {
  const cached = ocPlanCache.get(bin);
  if (cached === undefined || Date.now() - (ocPlanCacheTime.get(bin) ?? 0) >= MODEL_CACHE_TTL_MS) {
    const key = `plan:${bin}`;
    if (!catalogRefreshes.has(key) && (process.env.NODE_ENV !== 'test' || process.env.NEXUSLINK_TEST_AGENT_CATALOG === '1')) {
      catalogRefreshes.set(key, runCatalogCommand([bin, 'auth', 'list'], 5000).then((raw) => {
        const text = raw.toLowerCase();
        // OpenCode Go appears as a provider named "opencode"/"opencode-go", or by domain.
        const status = /\bopencode\b/.test(text) || text.includes('opencode.ai') || text.includes('go.opencode')
          ? 'go' : text.trim().length > 0 ? 'byok' : 'unknown';
        ocPlanCache.set(bin, status);
        ocPlanCacheTime.set(bin, Date.now());
      }).catch(() => {}).finally(() => catalogRefreshes.delete(key)));
    }
  }
  return cached ?? 'unknown';
}

/** Thinking variants each OpenCode model accepts; any other one fails the turn. */
const opencodeVariants = new Map<string, string[]>(); // keyed by provider/model
/** Context window each OpenCode model has, for the chat's stats. */
const opencodeContext = new Map<string, number>(); // keyed by provider/model
/** Models served on this PC, with their port. Such a server usually takes one chat at a time. */
const opencodeLocal = new Map<string, string>();
function rememberContext(id: string, model: unknown): void {
  const base = (model as { settings?: { baseURL?: unknown } } | null)?.settings?.baseURL;
  try {
    const url = new URL(String(base));
    if (['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)) opencodeLocal.set(id, url.port);
  } catch { /* an online model */ }
  const context = (model as { limit?: { context?: unknown } } | null)?.limit?.context;
  if (typeof context === 'number' && context > 0) opencodeContext.set(id, context);
}

/** `opencode api model.list` → picker rows, plus the variants each model accepts. */
export function parseOpencodeModelInfo(text: string): { models: AgentModelOption[]; variants: Map<string, string[]> } {
  const models: AgentModelOption[] = [];
  const variants = new Map<string, string[]>();
  let rows: unknown;
  try { rows = (JSON.parse(text) as { data?: unknown }).data; } catch { rows = undefined; }
  for (const row of Array.isArray(rows) ? rows : []) {
    if (typeof row?.providerID !== 'string' || typeof row.id !== 'string' || row.enabled === false) continue;
    const id = `${row.providerID}/${row.id}`;
    models.push({ id, name: typeof row.name === 'string' && row.name ? row.name : row.id });
    rememberContext(id, row);
    variants.set(id, (Array.isArray(row.variants) ? row.variants : [])
      .map((v: { id?: unknown }) => v?.id).filter((v: unknown): v is string => typeof v === 'string'));
  }
  return { models, variants };
}

/** Models in the container's own config: asking its CLI would start a container. */
export function parseQwenBoxModels(text: string): { models: AgentModelOption[]; variants: Map<string, string[]> } {
  const models: AgentModelOption[] = [];
  const variants = new Map<string, string[]>();
  const config = JSON.parse(text) as {
    model?: string;
    provider?: Record<string, { options?: { baseURL?: string }; models?: Record<string, { name?: string; variants?: Record<string, unknown> }> }>;
  };
  for (const [provider, def] of Object.entries(config.provider ?? {})) {
    for (const [model, info] of Object.entries(def.models ?? {})) {
      const id = `${provider}/${model}`;
      models.push({ id, name: info.name || model });
      rememberContext(id, { ...info, settings: def.options });
      variants.set(id, Object.keys(info.variants ?? {}));
    }
  }
  // The phone preselects the first row, so the configured default goes first.
  models.sort((a, b) => Number(b.id === config.model) - Number(a.id === config.model));
  return { models, variants };
}

async function fetchOpencodeModels(bin: string, network: boolean): Promise<AgentModelOption[]> {
  // `--refresh` left the CLI in v2; an older one still uses it to reach the network.
  let listed = network ? parseAgentModelList(await runCatalogCommand([bin, 'models', '--refresh'], 8000)) : [];
  if (!listed.some((m) => m.id.includes('/'))) listed = parseAgentModelList(await runCatalogCommand([bin, 'models'], 8000));
  listed = listed.filter((m) => m.id.includes('/'));
  // `models` has loaded this folder by now; a cold `api` call can answer with an empty list.
  const info = parseOpencodeModelInfo(await runCatalogCommand(
    [bin, 'api', 'model.list', '--param', `location[directory]=${process.cwd()}`], 8000));
  for (const [id, variants] of info.variants) opencodeVariants.set(id, variants);
  const names = new Map(info.models.map((m) => [m.id, m.name]));
  return listed.map((m) => ({ ...m, name: names.get(m.id) ?? m.name }));
}

async function fetchQwenBoxModels(): Promise<AgentModelOption[]> {
  const info = parseQwenBoxModels(readFileSync(join(homedir(), '.local', 'share', 'qwen-box', 'opencode.json'), 'utf8'));
  for (const [id, variants] of info.variants) opencodeVariants.set(id, variants);
  return info.models;
}

/** Refresh one agent's live model list in the background (never on the RPC thread). */
function refreshAgentModels(agentId: string, network = false): Promise<void> {
  const def = AGENT_DEFS.find((d) => d.id === agentId);
  if (!def?.bin || agentId === 'claude' || agentId === 'mock') return Promise.resolve();
  // Unit tests never shell out to the developer's real agent CLIs.
  if (process.env.NODE_ENV === 'test' && process.env.NEXUSLINK_TEST_AGENT_CATALOG !== '1') return Promise.resolve();
  const running = catalogRefreshes.get(agentId);
  if (running) return running;
  const bin = which(def.bin);
  if (!bin) return Promise.resolve();
  // Codex has no `models` command; its catalog is only exposed through app-server.
  const fetchLive = agentId === 'codex'
    ? fetchCodexModels(bin)
    : agentId === 'opencode'
      ? fetchOpencodeModels(bin, network)
      : agentId === 'qwen-box'
        ? fetchQwenBoxModels()
        : runCatalogCommand([bin, 'models'], 8000).then(parseAgentModelList);
  const job = fetchLive.then((live) => {
    if (live.length) {
      modelCache.set(agentId, augmentAgentModels(agentId, live));
      modelCacheLive.set(agentId, true);
    }
    modelCacheTime.set(agentId, Date.now());
  }).catch(() => {
    modelCacheTime.set(agentId, Date.now());
  }).finally(() => catalogRefreshes.delete(agentId));
  catalogRefreshes.set(agentId, job);
  return job;
}

function augmentAgentModels(agentId: string, models: AgentModelOption[]): AgentModelOption[] {
  return withModelThinkingLevels(agentId, models.map((m) => ({
    ...m,
    supportsEffort: m.supportsEffort ?? isModelEffortSupported(agentId, m.id),
  })));
}

/** Code Agent only: the session setting that `--effort ultracode` selects. */
export const ULTRACODE_THINKING = 'ultracode';

/**
 * Ultra Code is offered per model, not in the agent-wide thinkingLevels:
 * released phones label unknown levels "Medium", so a new agent-wide entry
 * would show them a second "Medium" that silently runs Ultra Code.
 */
function withModelThinkingLevels(agentId: string, models: AgentModelOption[]): AgentModelOption[] {
  if (agentId !== 'claude') return models;
  const base = AGENT_DEFS.find((d) => d.id === agentId)?.capabilities.thinkingLevels ?? [];
  return models.map((m) =>
    m.supportsEffort === false || !isModelEffortSupported(agentId, m.id)
      ? m
      : { ...m, thinkingLevels: [...base.filter((l) => l !== ULTRACODE_THINKING), ULTRACODE_THINKING] },
  );
}

/**
 * The thinking value an adapter receives. `ultracode` is a Code Agent setting;
 * any other agent gets its own highest advertised level instead, so the value
 * never reaches another CLI's flags.
 */
export function normalizeThinkingForAgent(agentId: string, thinking?: string): string | undefined {
  if ((thinking ?? '').toLowerCase() !== ULTRACODE_THINKING) return thinking;
  if (agentId === 'claude') return ULTRACODE_THINKING;
  const levels = AGENT_DEFS.find((d) => d.id === agentId)?.capabilities.thinkingLevels ?? [];
  return levels.at(-1) ?? 'high';
}

/**
 * Cached model catalog. Always answers immediately (live list when known,
 * built-in fallback otherwise) and refreshes stale entries in the background.
 */
export function listAgentModels(agentId: string, forceRefresh = false): AgentModelOption[] {
  const def = AGENT_DEFS.find((d) => d.id === agentId);
  if (!def) return [];
  const stale = Date.now() - (modelCacheTime.get(agentId) ?? 0) > MODEL_CACHE_TTL_MS;
  if (def.bin && (forceRefresh || stale)) void refreshAgentModels(agentId, forceRefresh);
  if (!modelCache.has(agentId)) modelCache.set(agentId, augmentAgentModels(agentId, def.capabilities.models));
  const models = augmentAgentModels(agentId, modelCache.get(agentId)!);
  return agentId === 'claude' ? withClaudeVersions(models) : models;
}

/** Await the background catalog refresh (tests and diagnostics). */
export async function refreshAgentCatalogs(): Promise<void> {
  await Promise.all(AGENT_DEFS.map((d) => refreshAgentModels(d.id)));
}

function warmAgentModelCatalogs(): void {
  // Test runs and headless tools must not spawn every agent CLI at import time.
  if (process.env.NODE_ENV === 'test' || process.env.NEXUSLINK_DISABLE_CHAT_DISCOVERY === '1') return;
  const timer = setTimeout(() => {
    for (const def of AGENT_DEFS) {
      if (!def.bin) continue;
      const bin = which(def.bin);
      if (!bin) continue;
      void refreshAgentModels(def.id);
      if (def.id === 'opencode') fetchOpencodeGoStatus(bin);
    }
  }, 2000);
  (timer as { unref?: () => void }).unref?.();
}

warmAgentModelCatalogs();

export function thinkingToEffort(thinking?: string): 'low' | 'medium' | 'high' | undefined {
  if (!thinking) return undefined;
  const t = thinking.toLowerCase();
  if (t === 'none' || t === 'off') return undefined;
  if (t === 'low' || t === 'minimal') return 'low';
  // `ultracode` only reaches here if a caller skipped normalizeThinkingForAgent:
  // treat it as the highest level these three-step CLIs know.
  if (t === 'high' || t === 'extra-high' || t === 'max' || t === 'xhigh' || t === ULTRACODE_THINKING) return 'high';
  return 'medium';
}

export function isModelEffortSupported(agentId?: string, modelId?: string): boolean {
  const agent = (agentId || '').toLowerCase().trim();
  const m = (modelId || '').toLowerCase().trim();
  if (agent === 'antigravity') {
    if (!m || m === 'default' || m === 'auto') return true;
    if (m.includes('claude') || m.includes('gpt-') || m.includes('grok') || m.includes('composer')) {
      return false;
    }
    return m.includes('gemini');
  }
  if (agent === 'claude') {
    // Measured with claude 2.1.319: default, sonnet, opus and haiku all send
    // the requested effort (and opus takes `ultracode`, sent as xhigh).
    return true;
  }
  if (agent === 'cursor') {
    if (m === 'auto') return false;
    if (m.includes('haiku') || m === 'gpt-4o-mini' || m.includes('gpt-4o-mini')) return false;
    return true;
  }
  if (agent === 'opencode') {
    if (m.includes('non-reasoning') || m.includes('standard')) return false;
    return true;
  }
  return true;
}

/** Antigravity `--effort` is Gemini-only; Claude/GPT models reject it. */
export function agyEffortFlag(model?: string, thinking?: string): 'low' | 'medium' | 'high' | undefined {
  const effort = thinkingToEffort(thinking);
  if (!effort) return undefined;
  const m = (model || '').toLowerCase();
  if (m.includes('claude') || m.includes('gpt-') || m.includes('grok') || m.includes('composer')) {
    return undefined;
  }
  return effort;
}

/** Cursor `--model` value, including `[effort=…]` when thinking is set. */
export function cursorModelFlag(model?: string, thinking?: string): string | undefined {
  const m = (model || '').trim();
  if (!m || m === 'auto' || m === 'default') return undefined;
  if (m.includes('[')) return m;
  if (!isModelEffortSupported('cursor', m)) return m;
  // Cursor model ids already encode thinking (…-thinking-high, …-xhigh).
  if (/thinking|xhigh|-high|-low|-medium|-max|-fast/i.test(m)) return m;
  const effort = thinkingToEffort(thinking);
  const extraHigh = ['extra-high', 'max', 'xhigh', ULTRACODE_THINKING].includes((thinking || '').toLowerCase());
  if (!effort || (effort === 'medium' && !extraHigh)) return m;
  return `${m}[effort=${effort}${extraHigh ? ',fast=false' : ''}]`;
}

export function withImageMentions(text: string, paths?: string[]): string {
  const body = text.trim() || (paths?.length ? 'Please look at the attached image(s).' : '');
  if (!paths?.length) return body;
  return `${body}\n\n${paths.map((p) => `@${p}`).join('\n')}`;
}

export function materializeAgentImages(
  sessionId: string,
  images: AgentImageAttachment[] | undefined,
): { paths: string[]; files: { name: string; mime: string; data: string }[] } {
  if (!images?.length) return { paths: [], files: [] };
  const dir = join(tmpdir(), 'nexuslink-agent-inbox', sessionId);
  mkdirSync(dir, { recursive: true });
  const paths: string[] = [];
  const files: { name: string; mime: string; data: string }[] = [];
  for (const img of images.slice(0, MAX_IMAGES)) {
    if (!img.data) continue;
    let raw: Buffer;
    try {
      raw = Buffer.from(img.data, 'base64');
    } catch {
      continue;
    }
    if (!raw.length || raw.length > MAX_IMAGE_BYTES) continue;
    const mime = (img.mime || 'image/jpeg').toLowerCase();
    if (!mime.startsWith('image/')) continue;
    const ext = mime.includes('png') ? 'png' : mime.includes('webp') ? 'webp' : mime.includes('gif') ? 'gif' : 'jpg';
    const rawName = (img.name || `photo.${ext}`).replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 80);
    const dest = join(dir, `${Date.now()}-${rawName || `photo.${ext}`}`);
    writeFileSync(dest, raw);
    paths.push(dest);
    files.push({ name: rawName || `photo.${ext}`, mime, data: img.data });
  }
  return { paths, files };
}

export function buildCursorArgv(opts: {
  bin: string;
  cwd: string;
  chatId?: string | null;
  text: string;
  model?: string;
  mode?: AgentMode;
  thinking?: string;
  imagePaths?: string[];
  catalog?: AgentModelOption[];
  permissionMode?: AgentSessionInfo['permissionMode'];
}): string[] {
  const argv = [
    opts.bin, '--print', '--output-format', 'stream-json',
    '--workspace', opts.cwd,
  ];
  // The gateway obtains approval before dispatching an Ask turn to this print-only CLI.
  if (opts.permissionMode) argv.push('--force');
  if (opts.mode === 'plan' || opts.mode === 'ask') argv.push('--mode', opts.mode);
  const resolved = pickModelVariant(opts.model, opts.thinking, opts.catalog ?? []);
  const model = cursorModelFlag(resolved, opts.thinking);
  if (model) argv.push('--model', model);
  if (opts.chatId) argv.push('--resume', opts.chatId);
  argv.push(withImageMentions(opts.text, opts.imagePaths));
  return argv;
}

const OPENCODE_VARIANTS = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'];

/**
 * The variant for a thinking level: the closest one the model offers on the
 * same side of medium. Medium, or a model whose variants are not known, uses
 * the model's default, because OpenCode refuses a variant the model lacks.
 */
export function opencodeVariant(thinking: string | undefined, offered: string[] | undefined): string | undefined {
  const want = thinking === 'extra-high' ? 'xhigh' : thinking === ULTRACODE_THINKING ? 'max' : thinking;
  const medium = OPENCODE_VARIANTS.indexOf('medium');
  const rank = OPENCODE_VARIANTS.indexOf(want ?? '');
  if (rank < 0 || rank === medium) return undefined;
  return (offered ?? [])
    .map((id) => ({ id, rank: OPENCODE_VARIANTS.indexOf(id) }))
    .filter((v) => v.rank >= 0 && (rank < medium ? v.rank < medium : v.rank > medium))
    .sort((a, b) => Math.abs(a.rank - rank) - Math.abs(b.rank - rank))[0]?.id;
}

/** OpenCode v2 runs in the process's working directory; it has no `--dir`. */
export function buildOpencodeArgv(opts: {
  bin: string;
  session?: string | null;
  text: string;
  model?: string;
  mode?: AgentMode;
  thinking?: string;
  /** Variants the model accepts, when known. */
  variants?: string[];
  imagePaths?: string[];
  permissionMode?: AgentSessionInfo['permissionMode'];
}): string[] {
  const argv = [opts.bin, 'run', '--format', 'json'];
  // Ask turns reach this adapter only after whole-turn approval in Nexus.
  if (opts.permissionMode) argv.push('--auto');
  if (opts.model && opts.model !== 'default') {
    const variant = opencodeVariant(opts.thinking, opts.variants);
    argv.push('--model', variant ? `${opts.model}#${variant}` : opts.model);
  }
  if (opts.mode === 'plan') argv.push('--agent', 'plan');
  if (opts.session) argv.push('--session', opts.session);
  for (const p of opts.imagePaths ?? []) argv.push('--file', p);
  // After `--`, a message that starts with a dash is text and not a flag.
  argv.push('--', opts.text.trim() || 'Please look at the attached image(s).');
  return argv;
}

export function buildAgyArgv(opts: {
  bin: string;
  cwd?: string;
  conversationId?: string | null;
  projectId?: string | null;
  newProject?: boolean;
  text: string;
  model?: string;
  mode?: AgentMode;
  thinking?: string;
  imagePaths?: string[];
  catalog?: AgentModelOption[];
  permissionMode?: AgentSessionInfo['permissionMode'];
}): string[] {
  const argv = [
    opts.bin,
    '--output-format', 'stream-json',
    '--dangerously-skip-permissions',
    '--print-timeout', '15m',
  ];
  if (opts.cwd) argv.push('--add-dir', opts.cwd);
  if (opts.newProject && !opts.conversationId) argv.push('--new-project');
  if (opts.projectId && opts.projectId !== 'default-cli-project') {
    argv.push('--project', opts.projectId);
  }
  if (opts.mode === 'plan') argv.push('--mode', 'plan');
  const resolved = pickModelVariant(opts.model, opts.thinking, opts.catalog ?? []);
  if (resolved && resolved !== 'default') argv.push('--model', resolved);
  const effort = agyEffortFlag(resolved || opts.model, opts.thinking);
  if (effort) argv.push('--effort', effort);
  if (opts.conversationId) argv.push('--conversation', opts.conversationId);
  argv.push('-p', withImageMentions(opts.text, opts.imagePaths));
  return argv;
}

export function claudeSpawnArgs(opts: {
  bin: string;
  model?: string;
  mode?: AgentMode;
  thinking?: string;
  resumeId?: string | null;
  /** Continue a copy of the resumed session (it belongs to another app). */
  forkSession?: boolean;
  permissionMode?: AgentSessionInfo['permissionMode'];
}): string[] {
  const argv = [
    opts.bin, '--print',
    '--input-format', 'stream-json',
    '--output-format', 'stream-json',
    '--verbose',
    '--permission-mode', opts.mode === 'plan' ? 'plan' : opts.permissionMode === 'full-access' ? 'bypassPermissions' : opts.permissionMode === 'ask' ? 'default' : 'acceptEdits',
    // Route permission prompts to us over stdin/stdout (control_request
    // can_use_tool). Without it --print silently denies anything that would ask.
    '--permission-prompt-tool', 'stdio',
  ];
  if (opts.model && opts.model !== 'default') argv.push('--model', opts.model);
  if (opts.resumeId) {
    argv.push('--resume', opts.resumeId);
    if (opts.forkSession) argv.push('--fork-session');
  }
  if (isModelEffortSupported('claude', opts.model)) {
    if ((opts.thinking ?? '').toLowerCase() === ULTRACODE_THINKING) {
      // In --print mode (CLI 2.1.319) this sends the same request as
      // `--effort xhigh`; see docs/AGENT-SUBAGENT-EVENTS.md.
      argv.push('--effort', ULTRACODE_THINKING);
    } else {
      const effort = thinkingToEffort(opts.thinking);
      if (effort && effort !== 'medium') argv.push('--effort', effort);
    }
  }
  return argv;
}

export function claudeUserContent(
  text: string,
  images?: { mime: string; data: string }[],
): unknown[] {
  const content: unknown[] = [];
  for (const img of images ?? []) {
    content.push({
      type: 'image',
      source: { type: 'base64', media_type: img.mime, data: img.data },
    });
  }
  content.push({ type: 'text', text: text.trim() || 'Please look at the attached image(s).' });
  return content;
}

// ---------------------------------------------------------------------------
// Sessions
// ---------------------------------------------------------------------------

interface AgentSession {
  /** Live step of a running OpenCode turn; gone when the turn ends. */
  progress?: OpencodeProgress;
  /** Port of the model server on this PC that the running turn uses. */
  localModel?: string;
  info: AgentSessionInfo;
  history: AgentEvent[];
  adapter: AgentAdapter;
  seq: number;
  pendingPermissions: Map<string, (allow: boolean) => void>;
}

interface AgentAdapter {
  prompt(text: string, opts?: AdapterPromptOpts): void;
  cancel(): void;
  close(): void;
  permission?(requestId: string, allow: boolean): void;
  bindHostChat?(id: string): void;
}

const agentSessions = new Map<string, AgentSession>();
const pendingApprovalEvents = new Map<string, Map<string, AgentEvent>>();
export function pendingAgentApprovals(id: string): AgentEvent[] {
  return [...(pendingApprovalEvents.get(id)?.values() ?? [])];
}
function settleApproval(session: AgentSession, requestId: string, outcome: string) {
  pendingApprovalEvents.get(session.info.agentSessionId)?.delete(requestId);
  session.info.taskState=pendingAgentApprovals(session.info.agentSessionId).length ? 'waiting' : session.info.busy ? 'running' : 'idle';
  emit(session,{kind:'status',refId:requestId,approvalOutcome:outcome as AgentEvent['approvalOutcome'],text:`Approval ${outcome}.`});
}


/**
 * Per-agent approval policy.
 *
 * 'ask' — surface every permission request to the phone and wait for an answer.
 * 'auto' — never ask; approve immediately so a turn can never block on a
 *          phone that is closed, backgrounded, or attached to another session.
 *
 * A permission request that nobody answers is worse than an unwanted one: the
 * agent sits blocked until its own timeout, so 'auto' is the escape hatch.
 */
export type AgentApprovalMode = 'ask' | 'auto';

const APPROVAL_MODES: readonly AgentApprovalMode[] = ['ask', 'auto'];

const approvalModes = new Map<string, AgentApprovalMode>();

function getApprovalStorePath(): string {
  const dir = process.env.NEXUSLINK_DATA_DIR || join(homedir(), '.cache', 'nexuslink');
  if (!existsSync(dir)) {
    try {
      mkdirSync(dir, { recursive: true });
    } catch (_) {}
  }
  return join(dir, 'agent_approval.json');
}

function loadApprovalModes(): void {
  try {
    const p = getApprovalStorePath();
    if (!existsSync(p)) return;
    const parsed = JSON.parse(readFileSync(p, 'utf-8')) as unknown;
    if (!parsed || typeof parsed !== 'object') return;
    for (const [agent, mode] of Object.entries(parsed as Record<string, unknown>)) {
      if (APPROVAL_MODES.includes(mode as AgentApprovalMode)) {
        approvalModes.set(agent, mode as AgentApprovalMode);
      }
    }
  } catch (_) {}
}

function saveApprovalModes(): void {
  try {
    writeFileSync(
      getApprovalStorePath(),
      JSON.stringify(Object.fromEntries(approvalModes), null, 2),
      'utf-8',
    );
  } catch (_) {}
}

loadApprovalModes();

export function getAgentApprovalMode(agentId: string): AgentApprovalMode {
  return approvalModes.get(agentId) ?? 'ask';
}

export function setAgentApprovalMode(agentId: string, mode: string): { ok: boolean; mode?: AgentApprovalMode } {
  if (!APPROVAL_MODES.includes(mode as AgentApprovalMode)) return { ok: false };
  approvalModes.set(agentId, mode as AgentApprovalMode);
  saveApprovalModes();
  return { ok: true, mode: mode as AgentApprovalMode };
}

/** How long a surfaced permission request may wait before the host auto-denies it. */
const PERMISSION_TIMEOUT_MS = 5 * 60 * 1000;

const permissionTimers = new Map<string, Map<string, ReturnType<typeof setTimeout>>>();

/**
 * Deny a permission request that nobody answered. Without this the CLI holds the
 * request open and the session is wedged until its own timeout, which is the
 * "asked on my PC, never reached my phone, request died" failure.
 */
function trackPermissionTimeout(session: AgentSession, requestId: string): void {
  const key = session.info.agentSessionId;
  let byRequest = permissionTimers.get(key);
  if (!byRequest) {
    byRequest = new Map();
    permissionTimers.set(key, byRequest);
  }
  byRequest.get(requestId)?.unref?.();
  const timer = setTimeout(() => {
    const pending = permissionTimers.get(key);
    pending?.delete(requestId);
    if (pending && !pending.size) permissionTimers.delete(key);
    const resolve = session.pendingPermissions.get(requestId);
    if (!resolve) return;
    session.pendingPermissions.delete(requestId);
    settleApproval(session, requestId, 'expired');
    resolve(false);
  }, PERMISSION_TIMEOUT_MS);
  timer.unref?.();
  byRequest.set(requestId, timer);
}

function clearPermissionTimeout(agentSessionId: string, requestId: string): void {
  const byRequest = permissionTimers.get(agentSessionId);
  const timer = byRequest?.get(requestId);
  if (!byRequest || timer === undefined) return;
  timer.unref?.();
  clearTimeout(timer);
  byRequest.delete(requestId);
  if (!byRequest.size) permissionTimers.delete(agentSessionId);
}

function clearAllPermissionTimeouts(agentSessionId: string): void {
  const byRequest = permissionTimers.get(agentSessionId);
  if (!byRequest) return;
  for (const timer of byRequest.values()) clearTimeout(timer);
  permissionTimers.delete(agentSessionId);
}

function getSessionsStorePath(): string {
  const dir = process.env.NEXUSLINK_DATA_DIR || join(homedir(), '.cache', 'nexuslink');
  if (!existsSync(dir)) {
    try {
      mkdirSync(dir, { recursive: true });
    } catch (_) {}
  }
  return join(dir, 'agent_sessions.json');
}

const savedSequences = new Map<string, number>();
const savedSummaries = new Map<string, string>();
function saveAgentSessionsToDisk(): void {
  for (const session of agentSessions.values()) {
    const id=session.info.agentSessionId;
    const events=session.history.filter(event=>event.seq>(savedSequences.get(id) ?? 0));
    const summary=JSON.stringify(session.info);
    if(!events.length && savedSummaries.get(id)===summary) continue;
    savedSummaries.set(id,summary);
    if(events.length)savedSequences.set(id,events.at(-1)!.seq);
    void persistAgent({info:{...session.info},events}).catch(error=>{
      savedSummaries.delete(id);savedSequences.delete(id);
      console.error('[agents] Persistence failed:',error.message);
    });
  }
}

/** True when the last user message was never followed by a result, an error or a stop. */
export function turnLeftOpen(history: AgentEvent[]): boolean {
  for (let i = history.length - 1; i >= 0; i--) {
    const e = history[i]!;
    if (e.agentId) continue;
    if (e.kind === 'result' || e.kind === 'error' || (e.kind === 'status' && e.text === 'cancelled')) return false;
    if (e.kind === 'user') return true;
  }
  return false;
}

let agentSessionsLoaded = false;
function loadAgentSessionsFromDisk(): void {
  if (agentSessionsLoaded) return;
  agentSessionsLoaded = true;
  try {
    const list = loadedAgentRows();
    if (!Array.isArray(list)) return;
    for (const item of list) {
      if (!item?.info?.agentSessionId || agentSessions.has(item.info.agentSessionId)) continue;
      const info: AgentSessionInfo = item.info;
      const def = AGENT_DEFS.find((d) => d.id === info.agent);
      if (!def) continue;
      const loaded = Array.isArray(item.history) ? sanitizeAgentHistory(item.history) : [];
      // No process survives a host restart: open tools and sub-agents end here.
      let history = closeDanglingAgents(closeDanglingToolStarts(loaded));
      // A turn that was running (busy, or its user message stored but busy
      // not yet) never gets its own end: give the phone one to show.
      // (The store has already turned busy/running into 'interrupted' by now.)
      const interrupted = (!!info.busy || ['running', 'waiting', 'interrupted'].includes(info.taskState ?? '')) && turnLeftOpen(history);
      if (interrupted) {
        history = [...history, {
          seq: history.reduce((m, e) => Math.max(m, e.seq ?? 0), 0) + 1,
          ts: Date.now(),
          kind: 'error',
          text: 'Interrupted: the PC host restarted while this turn was running. Send your message again to continue.',
          turnId: info.turnId,
        }];
      }
      const lastLoaded = loaded.reduce((m, e) => Math.max(m, e.seq ?? 0), 0);
      const settled = history.filter((e) => (e.seq ?? 0) > lastLoaded);
      const restored: AgentSessionInfo = { ...info, busy: false, status: 'running', taskState: interrupted ? 'interrupted' : (info.taskState || 'idle') };
      if (restored.runningAgents) restored.runningAgents = 0;
      if (settled.length) {
        // Store the closing events too, so agent.historyPage replays them.
        void persistAgent({ info: { ...restored }, events: settled })
          .catch((error) => console.error('[agents] Persistence failed:', error.message));
      }
      const session: AgentSession = {
        info: restored,
        history,
        adapter: null as unknown as AgentAdapter,
        seq: history.length > 0 ? (history[history.length - 1].seq ?? 0) : 0,
        pendingPermissions: new Map(),
      };
      session.adapter = def.makeAdapter(session);
      if (info.hostChatId) session.adapter.bindHostChat?.(info.hostChatId);
      agentSessions.set(info.agentSessionId, session);
    }
  } catch (_) {}
  // Restored sessions are never busy; replace any count the previous host left.
  writeBusyTurnsMarker();
}

/**
 * Streamed text arrives token by token. Each chunk is broadcast live, but
 * storage keeps one coalesced event per message (flushed on the next
 * non-text event, a new message, or after a second of quiet).
 */
const pendingDeltas = new Map<string, { session: AgentSession; event: AgentEvent; timer: ReturnType<typeof setTimeout> }>();
function flushDelta(agentSessionId: string): void {
  const pending = pendingDeltas.get(agentSessionId);
  if (!pending) return;
  pendingDeltas.delete(agentSessionId);
  clearTimeout(pending.timer);
  const { session, event } = pending;
  session.history.push(event);
  if (session.history.length > HISTORY_CAP) session.history.splice(0, 100);
  savedSequences.set(agentSessionId, Math.max(savedSequences.get(agentSessionId) ?? 0, session.seq));
  void persistAgent({ info: { ...session.info }, events: [event] }).catch((error) => console.error('[agents] Persistence failed:', error.message));
}
/** Persist any buffered streamed text now (before history reads). */
export function flushAgentDeltas(agentSessionId?: string): void {
  for (const id of agentSessionId ? [agentSessionId] : [...pendingDeltas.keys()]) flushDelta(id);
}
function emitDelta(session: AgentSession, event: Omit<AgentEvent, 'seq' | 'ts'>): void {
  const id = session.info.agentSessionId;
  silentTouch(session);
  const full: AgentEvent = { ...event, seq: ++session.seq, ts: Date.now(), turnId: session.info.turnId };
  session.info.updatedAt = full.ts;
  const activityChanged = session.info.activity !== 'responding';
  if (activityChanged) { session.info.activity = 'responding'; session.info.activityAt = full.ts; }
  const pending = pendingDeltas.get(id);
  if (pending && pending.event.refId === full.refId) {
    pending.event = { ...pending.event, text: (pending.event.text ?? '') + (full.text ?? '') };
    clearTimeout(pending.timer);
    pending.timer = setTimeout(() => flushDelta(id), 1000);
  } else {
    flushDelta(id);
    pendingDeltas.set(id, { session, event: full, timer: setTimeout(() => flushDelta(id), 1000) });
  }
  broadcast({ type: 'agent-event', agentSessionId: id, event: full });
  if (activityChanged) broadcast({ type: 'agent-session-update', session: { ...session.info } });
}

function emit(session: AgentSession, event: Omit<AgentEvent, 'seq' | 'ts'>): void {
  silentTouch(session);
  if (event.kind === 'text-delta') { emitDelta(session, event); return; }
  flushDelta(session.info.agentSessionId);
  if (isRedundantToolStart(session.history, event)) return;
  const full: AgentEvent = { ...event, seq: ++session.seq, ts: Date.now(), turnId: session.info.turnId };
  session.info.updatedAt=full.ts;
  const activity=sessionActivity(full);
  const activityChanged=activity!==undefined && activity!==session.info.activity;
  if(activityChanged){session.info.activity=activity;session.info.activityAt=full.ts;}
  if(['result','error','permission-request'].includes(full.kind) || (full.kind==='status' && full.text==='cancelled')){
    delete session.info.activity;delete session.info.activityAt;
  }
  if(full.kind==='user') { session.info.taskState='running'; session.info.preview=full.text?.slice(0,160); }
  if(full.kind==='permission-request' && full.refId) {
    session.info.taskState='waiting';
    const pending=pendingApprovalEvents.get(session.info.agentSessionId) ?? new Map<string,AgentEvent>();
    pending.set(full.refId,full);pendingApprovalEvents.set(session.info.agentSessionId,pending);
  }
  if(full.kind==='result') session.info.taskState='completed';
  if(full.kind==='error') session.info.taskState='failed';
  if(full.kind==='status' && full.text==='cancelled') session.info.taskState='canceled';
  session.history.push(full);
  if (session.history.length > HISTORY_CAP) session.history.splice(0, 100);
  savedSequences.set(session.info.agentSessionId, full.seq);
  const savedInfo={...session.info};
  void persistAgent({info:savedInfo,events:[full]}).then(()=>{
    broadcast({ type:'agent-event', agentSessionId:savedInfo.agentSessionId,event:full });
    // The session as it is now, not as it was when the event was emitted:
    // setBusy() may have run in between, and an older snapshot sent after it
    // would flip the phone's Working state the wrong way.
    if(activityChanged || ['result','error','permission-request','user','status','agent-start','agent-end'].includes(full.kind)) broadcast({type:'agent-session-update',session:{...session.info}});
  }).catch(error=>{
    session.info.taskState='failed';
    broadcast({type:'agent-event',agentSessionId:session.info.agentSessionId,event:{kind:'error',seq:++session.seq,ts:Date.now(),text:'Task history could not be saved. Check host storage.'}});
    console.error('[agents] Persistence failed:',error.message);
  });

  // If no active websocket clients are connected (e.g. mobile app is closed/screen off),
  // send a native push notification to registered devices.
  if (!hasActivePushSessions() && !isResultWhileAgentsRun(full, session.info)) {
    if (full.kind === 'result') {
      const title = session.info.title ? `Agent Done (${session.info.title})` : 'Agent is Done';
      const body = (full.text || '').trim() || 'The agent has finished working.';
      void sendAgentPushNotification({
        title,
        body: body.slice(0, 200),
        agentSessionId: session.info.agentSessionId,
        sessionTitle: session.info.title,
        kind: 'result',
      });
    } else if (full.kind === 'permission-request') {
      const title = `Action Required (${session.info.title || session.info.agent})`;
      // A push leaves the PC through a public relay; a question's text stays here.
      const body = full.toolName === QUESTION_TOOL ? 'A question is waiting for your answer. Open the chat.' : full.text || `Allow ${full.toolName ?? 'action'}?`;
      void sendAgentPushNotification({
        title,
        body: body.slice(0, 200),
        agentSessionId: session.info.agentSessionId,
        sessionTitle: session.info.title,
        kind: 'permission-request',
      });
    } else if (full.kind === 'error') {
      const title = session.info.title ? `Agent Error (${session.info.title})` : 'Agent Encountered an Error';
      const body = (full.text || '').trim() || 'An error occurred during execution.';
      void sendAgentPushNotification({
        title,
        body: body.slice(0, 200),
        agentSessionId: session.info.agentSessionId,
        sessionTitle: session.info.title,
        kind: 'error',
      });
    }
  }
}

/**
 * A result while sub-agents still run is not "done": background agents bring
 * a second round with its own result, and that one sends the push instead.
 */
export function isResultWhileAgentsRun(event: Pick<AgentEvent, 'kind'>, info: Pick<AgentSessionInfo, 'runningAgents'>): boolean {
  return event.kind === 'result' && (info.runningAgents ?? 0) > 0;
}

// ---------------------------------------------------------------------------
// Silent-turn watchdog: a busy turn that goes quiet gets one status line.
// Never kills or changes busy; works for every adapter because it only looks
// at emit() and setBusy().
// ---------------------------------------------------------------------------

export const SILENT_TURN_MS = 10 * 60 * 1000;
export const SILENT_TURN_TEXT = 'No output for 10 min. Still running; tap Stop if it looks stuck.';
/** Mutable so tests can shorten the threshold and fake the clock. */
export const silentWatchdogConfig: { thresholdMs: number; now: () => number } = {
  thresholdMs: SILENT_TURN_MS,
  now: () => Date.now(),
};
interface SilentWatch { timer?: ReturnType<typeof setTimeout>; last: number; fired: boolean }
const silentWatches = new Map<string, SilentWatch>();
let silentWatchdogEmitting = false;

function silentSchedule(session: AgentSession, watch: SilentWatch, delay: number): void {
  if (watch.timer) clearTimeout(watch.timer);
  watch.timer = setTimeout(() => silentCheck(session), Math.max(1, delay));
  (watch.timer as { unref?: () => void }).unref?.();
}

function silentCheck(session: AgentSession): void {
  const id = session.info.agentSessionId;
  const watch = silentWatches.get(id);
  if (!watch) return;
  watch.timer = undefined;
  if (!session.info.busy) { silentWatches.delete(id); return; }
  const { thresholdMs, now } = silentWatchdogConfig;
  const remaining = watch.last + thresholdMs - now();
  if (remaining > 0) { silentSchedule(session, watch, remaining); return; }
  const waiting = session.pendingPermissions.size > 0 || pendingAgentApprovals(id).length > 0;
  // A tool still running is not silence: look again after another threshold.
  if (waiting || unmatchedToolStarts(session.history).length > 0) { silentSchedule(session, watch, thresholdMs); return; }
  watch.fired = true;
  silentWatchdogEmitting = true;
  try { emit(session, { kind: 'status', text: SILENT_TURN_TEXT }); } finally { silentWatchdogEmitting = false; }
}

function silentTouch(session: AgentSession): void {
  if (silentWatchdogEmitting) return;
  const watch = silentWatches.get(session.info.agentSessionId);
  if (!watch) return;
  watch.last = silentWatchdogConfig.now();
  if (watch.fired) {
    watch.fired = false;
    silentSchedule(session, watch, silentWatchdogConfig.thresholdMs);
  }
}

function silentArm(session: AgentSession): void {
  const id = session.info.agentSessionId;
  if (silentWatches.has(id)) return;
  const watch: SilentWatch = { last: silentWatchdogConfig.now(), fired: false };
  silentWatches.set(id, watch);
  silentSchedule(session, watch, silentWatchdogConfig.thresholdMs);
}

function silentDisarm(id: string): void {
  const watch = silentWatches.get(id);
  if (watch?.timer) clearTimeout(watch.timer);
  silentWatches.delete(id);
}

/** Test hooks: drive emit/setBusy on a live session without a real adapter. */
export const agentWatchdogTestHooks = {
  emit: (id: string, event: Omit<AgentEvent, 'seq' | 'ts'>) => { const s = agentSessions.get(id); if (s) emit(s, event); },
  setBusy: (id: string, busy: boolean) => { const s = agentSessions.get(id); if (s) setBusy(s, busy); },
  pendingPermissions: (id: string) => agentSessions.get(id)?.pendingPermissions,
  watching: (id: string) => silentWatches.has(id),
};

function setBusy(session: AgentSession, busy: boolean): void {
  session.info.busy = busy;
  if (busy) silentArm(session); else silentDisarm(session.info.agentSessionId);
  writeBusyTurnsMarker();
  broadcast({ type: 'agent-session-update', session: { ...session.info } });
}

/** Where scripts/deploy-host.sh reads how many agent turns are running. */
export function busyTurnsMarkerPath(): string {
  return join(process.env.NEXUSLINK_DATA_DIR || join(homedir(), '.cache', 'nexuslink'), 'busy-turns.json');
}

/** Record the running-turn count so a deferred restart can wait for zero. */
export function writeBusyTurnsMarker(): void {
  const busy = [...agentSessions.values()].filter((s) => s.info.busy).length;
  try {
    const path = busyTurnsMarkerPath();
    mkdirSync(join(path, '..'), { recursive: true });
    writeFileSync(path, JSON.stringify({ busy, pid: process.pid, ts: Date.now() }));
  } catch { /* best effort */ }
}

/** Expand ~ and require an existing directory. Any path is allowed for now. */
export function resolveAgentCwd(cwd?: string, opts?: { fallbackHome?: boolean }): string {
  const home = homedir();
  const raw = (cwd ?? '').trim();
  let path: string;
  if (!raw || raw === '~') {
    path = home;
  } else if (raw.startsWith('~/') || raw.startsWith('~\\')) {
    path = join(home, raw.slice(2));
  } else if (process.platform === 'win32' && (raw === '/' || raw.startsWith('/home/'))) {
    path = home;
  } else {
    path = raw;
  }
  if (existsSync(path) && statSync(path).isDirectory()) {
    try {
      return realpathSync(path).replace(/\\/g, '/');
    } catch {
      return path.replace(/\\/g, '/');
    }
  }
  if (opts?.fallbackHome) return home.replace(/\\/g, '/');
  throw new Error(existsSync(path) ? `not a directory: ${path}` : `directory not found: ${path}`);
}

export function isDefaultSessionTitle(title: string | undefined, agentId?: string): boolean {
  const current = (title || '').trim();
  const def = agentId ? AGENT_DEFS.find((d) => d.id === agentId) : undefined;
  return (
    !current ||
    current === 'Agent' ||
    current === 'Host chat' ||
    current === 'New chat' ||
    current === (def?.name ?? '') ||
    current === 'Antigravity' ||
    current === 'OpenCode' ||
    current === 'Qwen Docker' ||
    current === 'Cursor CLI' ||
    current === 'Claude Code' ||
    current === 'Code Agent' ||
    current === 'Demo Agent'
  );
}

export function createAgentSession(
  agentId: string,
  cwd?: string,
  title?: string,
  opts?: { hostChatId?: string },
): AgentSessionInfo {
  loadAgentSessionsFromDisk();
  const def = AGENT_DEFS.find((d) => d.id === agentId);
  if (!def) throw new Error(`unknown agent: ${agentId}`);
  if (def.bin && !which(def.bin)) throw new Error(`${def.name} CLI not installed on the host`);

  const info: AgentSessionInfo = {
    agentSessionId: crypto.randomUUID(),
    agent: agentId,
    icon: getCachedAgentIcon(agentId),
    cwd: resolveAgentCwd(cwd),
    title: title || def.name,
    createdAt: Date.now(),
    busy: false,
    status: 'running',
    taskState: 'idle',
    updatedAt: Date.now(),
    hostChatId: opts?.hostChatId,
    imported: !!opts?.hostChatId,
  };
  const session: AgentSession = {
    info, history: [], adapter: null as unknown as AgentAdapter, seq: 0,
    pendingPermissions: new Map(),
  };
  session.adapter = def.makeAdapter(session);
  if (opts?.hostChatId) session.adapter.bindHostChat?.(opts.hostChatId);
  agentSessions.set(info.agentSessionId, session);
  saveAgentSessionsToDisk();
  broadcast({ type: 'agent-session-update', session: { ...info } });
  return { ...info };
}

/** Save a chat override; the gateway and adapter apply it before the next turn. */
export function setAgentPermissionMode(agentSessionId: string, mode: string): { ok: boolean; reason?: string; session?: AgentSessionInfo } {
  loadAgentSessionsFromDisk();
  const session = agentSessions.get(agentSessionId);
  if (!session || session.info.status !== 'running') return { ok: false, reason: 'This chat is closed.' };
  if (session.info.busy || session.pendingPermissions.size || session.info.runningAgents) return { ok: false, reason: 'Stop the current reply and wait for background agents before changing permissions.' };
  if (mode !== 'ask' && mode !== 'full-access') return { ok: false, reason: 'Unknown permission mode.' };
  session.info.permissionMode = mode;
  saveAgentSessionsToDisk();
  broadcast({ type: 'agent-session-update', session: { ...session.info } });
  return { ok: true, session: { ...session.info } };
}

/** Print-only providers cannot pause individual tools reliably: approve before spawning. */
export function usesTurnApproval(agent: string): boolean {
  return !['claude', 'codex', 'mock'].includes(agent);
}

function sessionApprovalMode(session: AgentSession): AgentApprovalMode {
  if (session.info.permissionMode === 'full-access') return 'auto';
  if (session.info.permissionMode === 'ask') return usesTurnApproval(session.info.agent) ? 'auto' : 'ask';
  return getAgentApprovalMode(session.info.agent);
}

/** Explicit overrides avoid inheriting a PC-wide never/danger-full-access configuration. */
export function codexPermissionPolicy(mode: AgentSessionInfo['permissionMode'], cwd: string) {
  if (mode === 'ask') return {
    approvalPolicy: 'untrusted',
    approvalsReviewer: 'user',
    sandboxPolicy: { type: 'workspaceWrite', writableRoots: [cwd], networkAccess: false },
  };
  if (mode === 'full-access') return {
    approvalPolicy: 'never',
    sandboxPolicy: { type: 'dangerFullAccess' },
  };
  return {};
}

export function listAgentSessions(): AgentSessionInfo[] {
  loadAgentSessionsFromDisk();
  return [...agentSessions.values()]
    .map((s) => ({
      ...s.info,
      icon: s.info.icon ?? getCachedAgentIcon(s.info.agent),
    }))
    .sort((a, b) => b.createdAt - a.createdAt);
}

function seedHistory(session: AgentSession, events: HostChatDelta[]): void {
  for (const ev of events.slice(-HISTORY_CAP)) {
    session.history.push({
      ...ev,
      seq: ++session.seq,
      ts: ev.ts || Date.now(),
    });
  }
}

export function listHostChats(agent?: string): AgentHostChat[] {
  const want = (id: string) => !agent || agent === id;
  const out: AgentHostChat[] = [];
  if (want('opencode')) {
    const bin = which('opencode');
    if (bin) out.push(...listOpencodeHostChats(bin));
  }
  if (want('cursor')) {
    out.push(...listCursorCliHostChats(which('cursor-agent') !== null));
    out.push(...listCursorIdeHostChats());
  }
  if (want('codex')) {
    out.push(...listCodexHostChats());
  }
  if (want('antigravity')) {
    out.push(...listAgyHostChats());
  }
  if (want('claude')) {
    out.push(...listClaudeHostChats());
  }
  // New agents: append their list*HostChats() here. normalizeHostChat fills
  // source + cwd so the phone always shows `Source · /folder`.
  return out
    .map((c) => {
      const norm = normalizeHostChat(c);
      return {
        ...norm,
        icon: getCachedAgentIcon(norm.agent),
      };
    })
    .sort((a, b) => b.updatedAt - a.updatedAt)
    .slice(0, 80);
}

/** Parent PID from /proc (Linux), or undefined. */
function parentPid(pid: number): number | undefined {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    // Field 4, after the parenthesised command name (which may contain spaces).
    const ppid = Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[1]);
    return Number.isFinite(ppid) ? ppid : undefined;
  } catch {
    return undefined;
  }
}
function isOwnDescendant(pid: number): boolean {
  let current: number | undefined = pid;
  for (let depth = 0; current && current > 1 && depth < 32; depth++) {
    current = parentPid(current);
    if (current === process.pid) return true;
  }
  return false;
}

/**
 * Processes NexusLink itself started for this chat. A chat ID appearing in some
 * other process's command line (e.g. Claude Desktop keeping `claude --resume=<id>`
 * alive while idle) is neither "busy" nor ours to signal.
 */
export function findHostChatProcesses(agent: string, hostChatId: string): number[] {
  const pids: number[] = [];
  if (!hostChatId || process.platform !== 'linux') return pids;
  try {
    for (const entry of readdirSync('/proc')) {
      if (!/^[0-9]+$/.test(entry)) continue;
      const pid = Number(entry);
      if (pid === process.pid) continue;
      try {
        const args = readFileSync(`/proc/${entry}/cmdline`, 'utf8').split('\0');
        if (!args.some((arg) => arg === hostChatId || arg.endsWith(`=${hostChatId}`))) continue;
        if (isOwnDescendant(pid)) pids.push(pid);
      } catch { /* exited */ }
    }
  } catch { /* no procfs */ }
  return pids;
}

/** Busy only when NexusLink is running a turn; native activity comes from the chat library's live status. */
export function isHostChatBusy(agent: string, hostChatId: string, _cwd?: string): boolean {
  loadAgentSessionsFromDisk();
  return [...agentSessions.values()].some(
    (s) => s.info.agent === agent && (s.info.hostChatId === hostChatId || s.info.agentSessionId === hostChatId) && s.info.status === 'running' && s.info.busy,
  );
}

/** Interrupt only processes NexusLink spawned for this chat. */
export function killHostChatProcesses(agent: string, hostChatId: string): boolean {
  let killed = false;
  for (const pid of findHostChatProcesses(agent, hostChatId)) {
    try {
      process.kill(pid, 'SIGINT');
      killed = true;
    } catch { /* exited */ }
  }
  return killed;
}

export function openHostChat(params: {
  agent: string;
  hostChatId: string;
  cwd?: string;
  title?: string;
  /** Pre-parsed native transcript (from the chat library worker); skips the synchronous parse. */
  history?: HostChatDelta[];
  /** Native activity time, so attaching never makes an old chat look brand new. */
  updatedAt?: number;
}): AgentSessionInfo {
  loadAgentSessionsFromDisk();
  const { agent, hostChatId } = params;
  if (!hostChatId) throw new Error('missing hostChatId');
  const existing = [...agentSessions.values()].find(
    (s) => s.info.agent === agent && s.info.hostChatId === hostChatId,
  );
  if (existing) {
    existing.info.status = 'running';
    existing.info.icon = existing.info.icon ?? getCachedAgentIcon(agent);
    if (params.cwd?.trim()) {
      existing.info.cwd = resolveAgentCwd(params.cwd);
    }
    const busy = isHostChatBusy(agent, hostChatId, existing.info.cwd);
    if (busy !== existing.info.busy) {
      existing.info.busy = busy;
    }
    existing.info.imported = false;
    saveAgentSessionsToDisk();
    broadcast({ type: 'agent-session-update', session: { ...existing.info } });
    return { ...existing.info };
  }

  const viewOnly = hostChatId.startsWith('ide:');
  const inferred = params.cwd?.trim()
    ? ''
    : (listHostChats(agent).find((c) => c.hostChatId === hostChatId)?.cwd ?? '');
  const cwd = params.cwd?.trim()
    ? resolveAgentCwd(params.cwd)
    : inferred.trim()
      ? resolveAgentCwd(inferred)
      : resolveAgentCwd(params.cwd, { fallbackHome: true });
  const title = params.title || 'Host chat';
  const info = createAgentSession(agent, cwd, title, { hostChatId });
  const session = agentSessions.get(info.agentSessionId);
  if (!session) return info;
  session.info.imported = false;
  const busy = isHostChatBusy(agent, hostChatId, cwd);
  if (busy) {
    session.info.busy = true;
  }
  if (params.updatedAt && Number.isFinite(params.updatedAt)) session.info.updatedAt = params.updatedAt;
  const def = AGENT_DEFS.find((d) => d.id === agent);
  const bin = def?.bin ? which(def.bin) : null;
  const history = params.history ?? loadHostChatHistory(agent, hostChatId, bin);
  seedHistory(session, history);
  if (!history.length) {
    seedHistory(session, [{
      kind: 'status',
      text: viewOnly
        ? 'Loaded from Cursor IDE. Read only. Start a new chat to use Cursor CLI.'
        : 'Opened this conversation from the PC. Send a message to continue it.',
      ts: Date.now(),
    }]);
  } else if (viewOnly) {
    seedHistory(session, [{
      kind: 'status',
      text: 'Cursor IDE chats are read only. Start a new chat to use Cursor CLI.',
      ts: Date.now(),
    }]);
  }
  saveAgentSessionsToDisk();
  return { ...session.info };
}

export function agentHistory(agentSessionId: string): AgentEvent[] {
  loadAgentSessionsFromDisk();
  const session = agentSessions.get(agentSessionId);
  if (!session) return [];
  flushDelta(agentSessionId);
  if (session.history.length === 0 && session.info.hostChatId) {
    const def = AGENT_DEFS.find((d) => d.id === session.info.agent);
    const bin = def?.bin ? which(def.bin) : null;
    const history = loadHostChatHistory(session.info.agent, session.info.hostChatId, bin);
    seedHistory(session, history);
  }
  session.history = sanitizeAgentHistory(session.history);
  // Background sub-agents keep tools open after the turn's result.
  if (!session.info.busy && !(session.info.runningAgents ?? 0)) {
    const settled = closeDanglingAgents(closeDanglingToolStarts(session.history));
    if (settled.length !== session.history.length) {
      session.history = settled;
      session.seq = Math.max(session.seq, settled[settled.length - 1]?.seq ?? 0);
      saveAgentSessionsToDisk();
    }
  }
  return session.history.slice();
}

export function promptAgent(
  agentSessionId: string,
  text: string,
  opts: AgentPromptOpts = {},
): { ok: boolean; reason?: string } {
  loadAgentSessionsFromDisk();
  const session = agentSessions.get(agentSessionId);
  if (!session || session.info.status !== 'running') return { ok: false, reason: 'This task is closed. Start a new chat.' };
  if (session.info.hostChatId?.startsWith('ide:')) throw new Error('Cursor IDE chats are read only. Start a new chat to use Cursor CLI.');
  if(session.info.busy) throw new Error('This task is already working. Stop it before sending another prompt.');
  session.info.turnId=crypto.randomUUID();
  const materialized = materializeAgentImages(session.info.agentSessionId, opts.images);
  const key = parseEnvApiKey(text, ['CURSOR_API_KEY', 'GEMINI_API_KEY', 'GOOGLE_API_KEY', 'OPENAI_API_KEY']);
  const display = (key ? `${key.name}=••••` : text.trim())
    || (materialized.files.length ? 'Attached photo(s)' : '');
  if (!display) return { ok: false, reason: 'Type a message or attach a photo.' };

  // Auto-name the session if it still has the default/generic name
  if (isDefaultSessionTitle(session.info.title, session.info.agent)) {
    const newTitle = clipTitle(display);
    if (newTitle) {
      session.info.title = newTitle;
      saveAgentSessionsToDisk();
      broadcast({ type: 'agent-session-update', session: { ...session.info } });
    }
  }

  emit(session, {
    kind: 'user',
    text: display,
    images: materialized.files.map((f) => f.name),
  });
  setBusy(session, true);
  const dispatch = () => session.adapter.prompt(text.trim() || 'Please look at the attached image(s).', {
    permissionMode: session.info.permissionMode,
    model: opts.model,
    mode: opts.mode,
    thinking: normalizeThinkingForAgent(session.info.agent, opts.thinking),
    imagePaths: materialized.paths,
    images: materialized.files,
  });
  if (session.info.permissionMode === 'ask' && usesTurnApproval(session.info.agent)) {
    const turnId = session.info.turnId;
    const requestId = `turn-approval-${turnId}`;
    session.pendingPermissions.set(requestId, allow => {
      // A stopped, replaced or closed turn must never start from an old card.
      if (!session.info.busy || session.info.turnId !== turnId || !agentSessions.has(agentSessionId)) return;
      if (allow) dispatch();
      else {
        setBusy(session, false);
        emit(session, { kind: 'result', text: 'Turn not started: permission was denied or expired.' });
      }
    });
    emit(session, {
      kind: 'permission-request', refId: requestId, toolName: 'Run agent turn',
      toolInput: JSON.stringify({ agent: session.info.agent, cwd: session.info.cwd, prompt: display }),
      text: 'Allow this entire turn? The agent may edit files, run commands and use the network within its PC policy. Individual tools will not ask again during this turn.',
    });
    trackPermissionTimeout(session, requestId);
  } else dispatch();
  return { ok: true };
}

/**
 * What a turn NexusLink is driving is doing right now, in the same shape the
 * chat library reports for chats running in other apps.
 */
export function agentSessionLive(agentSessionId: string): ChatLive | undefined {
  const session = agentSessions.get(agentSessionId);
  if (!session || !(session.info.busy || session.info.taskState === 'waiting')) return undefined;
  const recent = session.history.slice(-300);
  const waiting = pendingAgentApprovals(agentSessionId).at(-1);
  const open = unmatchedToolStarts(recent).at(-1);
  let lastText = pendingDeltas.get(agentSessionId)?.event.text;
  let turnStartedAt: number | undefined;
  for (let i = recent.length - 1; i >= 0; i--) {
    const e = recent[i]!;
    if (lastText === undefined && (e.kind === 'text' || e.kind === 'text-delta') && e.text?.trim()) lastText = e.text;
    if (e.kind === 'user') { turnStartedAt = e.ts; break; }
  }
  const last = recent.at(-1);
  const current = waiting ?? open;
  const progress = waiting ? undefined : session.progress;
  const described = progress
    ? { step: progress.current().label, activity: progress.activity }
    : current
    ? describeTool(current.toolName ?? 'tool', current.toolInput)
    : last?.kind === 'thinking' ? { step: 'Thinking', activity: 'thinking' } : { step: lastText ? 'Responding' : 'Thinking', activity: lastText ? 'responding' : 'thinking' };
  const live: ChatLive = {
    state: waiting ? 'waiting' : 'working',
    step: described.step,
    activity: waiting ? 'waiting' : described.activity,
    via: 'nexuslink',
  };
  if (current?.toolName) live.tool = current.toolName;
  if (waiting) live.waitingFor = clip(waiting.text || `Approve ${waiting.toolName ?? 'action'}`, 200);
  if (turnStartedAt) live.turnStartedAt = turnStartedAt;
  if (session.info.updatedAt) live.updatedAt = session.info.updatedAt;
  const text = clip(lastText);
  if (text) live.lastText = text;
  return live;
}

/** The database behind an OpenCode chat; a Qwen Docker folder has its own. */
function opencodeDbPath(agent: string, cwd: string): string {
  if (agent !== 'qwen-box') return join(providerRoots().opencode, 'opencode.db');
  let folder = cwd;
  try { folder = realpathSync(cwd); } catch { /* the folder is gone; its chats may not be */ }
  const key = createHash('sha256').update(folder).digest('hex').slice(0, 12);
  return join(homedir(), '.local', 'share', 'qwen-box', 'homes', key, '.local', 'share', 'opencode', 'opencode.db');
}

/** Tokens, speed and context use of one OpenCode or Qwen Docker chat. */
export function opencodeSessionStats(params: { agentSessionId?: unknown; nativeId?: unknown }): OpencodeStats | null {
  loadAgentSessionsFromDisk();
  const session = typeof params.agentSessionId === 'string' ? agentSessions.get(params.agentSessionId) : undefined;
  if (session && session.info.agent !== 'opencode' && session.info.agent !== 'qwen-box') return null;
  const id = session?.info.hostChatId ?? params.nativeId;
  if (!validOpencodeSession(id)) return null;
  const agent = session?.info.agent ?? 'opencode';
  const stats = readOpencodeStats(opencodeDbPath(agent, session?.info.cwd ?? ''), id);
  if (!stats) return null;
  const limit = stats.model ? opencodeContext.get(stats.model) : undefined;
  if (limit) stats.contextLimit = limit;
  else void refreshAgentModels(agent);
  if (session?.info.busy) {
    stats.running = true;
    if (session.progress) stats.live = session.progress.current();
  }
  return stats;
}

export function renameAgentSession(
  agentSessionId: string,
  title: string,
): { ok: boolean; title: string } {
  loadAgentSessionsFromDisk();
  const session = agentSessions.get(agentSessionId);
  if (!session) return { ok: false, title: '' };
  const cleaned = clipTitle(title) || session.info.title;
  session.info.title = cleaned;
  saveAgentSessionsToDisk();
  broadcast({ type: 'agent-session-update', session: { ...session.info } });
  return { ok: true, title: cleaned };
}

export function setAgentSessionCwd(
  agentSessionId: string,
  cwd: string,
): AgentSessionInfo {
  loadAgentSessionsFromDisk();
  const session = agentSessions.get(agentSessionId);
  if (!session) throw new Error('session not found');
  session.info.cwd = resolveAgentCwd(cwd);
  saveAgentSessionsToDisk();
  broadcast({ type: 'agent-session-update', session: { ...session.info } });
  return { ...session.info };
}

export function cancelAgent(agentSessionId: string): { ok: boolean } {
  const session = agentSessions.get(agentSessionId);
  if (!session) return { ok: false };
  session.adapter.cancel();
  // OpenCode cancels its background work on the first signal; a second one makes
  // it quit before that, and the work would go on without the chat.
  if (session.info.hostChatId && !(session.adapter instanceof OpenCodeAdapter)) {
    killHostChatProcesses(session.info.agent, session.info.hostChatId);
  }
  const settled = closeDanglingAgents(closeDanglingToolStarts(session.history, 'Stopped.'), 'Stopped.');
  if (settled.length !== session.history.length) {
    session.history = settled;
    session.seq = Math.max(session.seq, settled[settled.length - 1]?.seq ?? 0);
    saveAgentSessionsToDisk();
  }
  for(const event of pendingAgentApprovals(agentSessionId)) settleApproval(session,event.refId!,'canceled');
  clearAllPermissionTimeouts(agentSessionId);
  session.pendingPermissions.clear();
  emit(session, { kind: 'status', text: 'cancelled' });
  setBusy(session, false);
  return { ok: true };
}

export function closeAgentSession(agentSessionId: string): { ok: boolean } {
  const session = agentSessions.get(agentSessionId);
  if (!session) return { ok: false };
  flushDelta(agentSessionId);
  silentDisarm(agentSessionId);
  clearAllPermissionTimeouts(agentSessionId);
  session.adapter?.close?.();
  session.info.status = 'exited';
  agentSessions.delete(agentSessionId);
  void persistAgent({delete:agentSessionId}).catch(error=>console.error(error.message));
  saveAgentSessionsToDisk();
  broadcast({ type: 'agent-session-deleted', agentSessionId });
  return { ok: true };
}

/** ACP-shaped session/request_permission response from the phone. */
/** The tool name of an agent's question; its toolInput is `{questions: OpencodeQuestion[]}`. */
const QUESTION_TOOL = 'question';

function settleQuestion(session: AgentSession, requestId: string, outcome: AgentEvent['approvalOutcome'], text: string): void {
  pendingApprovalEvents.get(session.info.agentSessionId)?.delete(requestId);
  session.info.taskState = pendingAgentApprovals(session.info.agentSessionId).length ? 'waiting' : session.info.busy ? 'running' : 'idle';
  emit(session, { kind: 'status', refId: requestId, approvalOutcome: outcome, text });
}

/** Pass the user's answers to the question an agent is waiting on. */
export async function answerAgentQuestion(agentSessionId: string, requestId: string, answers: unknown): Promise<{ ok: boolean; reason?: string }> {
  const session = agentSessions.get(agentSessionId);
  const asked = pendingApprovalEvents.get(agentSessionId)?.get(requestId);
  if (!session || !asked || !(session.adapter instanceof OpenCodeAdapter)) return { ok: false, reason: 'This question is already closed.' };
  const reason = await session.adapter.answer(requestId, answers);
  if (reason) return { ok: false, reason };
  const given = answers as Record<string, string | string[]>;
  const { questions } = JSON.parse(asked.toolInput ?? '{}') as { questions: OpencodeQuestion[] };
  const lines = questions.map((q) => {
    const values = [given[q.key] ?? []].flat().map((v) => q.options.find((o) => o.value === v)?.label ?? v);
    return `${q.header ?? q.question}: ${values.join(', ')}`;
  });
  settleQuestion(session, requestId, 'allowed', `You answered. ${lines.join(' · ')}`);
  return { ok: true };
}

export function resolveAgentPermission(
  agentSessionId: string,
  requestId: string,
  allow: boolean,
): { ok: boolean; reason?: string } {
  const session = agentSessions.get(agentSessionId);
  if (!session) return { ok: false, reason: 'unknown session' };
  const asked = pendingApprovalEvents.get(agentSessionId)?.get(requestId);
  if (!asked) return {ok:false,reason:'request already expired'};
  if (asked.toolName === QUESTION_TOOL && session.adapter instanceof OpenCodeAdapter) {
    // "Allow" from a notification or an older app says nothing about which answer.
    if (allow) return { ok: false, reason: 'This is a question. Open the chat in the latest Nexus Link app to pick an answer.' };
    settleQuestion(session, requestId, 'denied', 'You skipped the question. The agent decides for itself.');
    session.adapter.permission(requestId, false);
    return { ok: true };
  }
  const pending = session.pendingPermissions.get(requestId);
  if (pending) {
    clearPermissionTimeout(agentSessionId, requestId);
    session.pendingPermissions.delete(requestId);
    settleApproval(session, requestId, allow ? 'allowed' : 'denied');
    pending(allow);
    return { ok: true };
  }
  if (session.adapter.permission) {
    clearPermissionTimeout(agentSessionId, requestId);
    settleApproval(session, requestId, allow ? 'allowed' : 'denied');
    session.adapter.permission(requestId, allow);
    return { ok: true };
  }
  // Previously this returned ok:true unconditionally, so a stale card in the
  // phone looked accepted while the agent was still blocked. Say so instead.
  return { ok: false, reason: 'request already expired' };
}

// ---------------------------------------------------------------------------
// Shared stream-json plumbing
// ---------------------------------------------------------------------------

async function pumpJsonLines(proc: Proc, onLine: (msg: Record<string, unknown>) => void): Promise<void> {
  const reader = (proc.stdout as unknown as ReadableStream<Uint8Array>).getReader();
  const decoder = new TextDecoder();
  let buf = '';
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      let nl: number;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        try {
          onLine(JSON.parse(line));
        } catch {
          // non-JSON noise (progress spinners etc.)
        }
      }
    }
  } finally {
    reader.releaseLock();
  }
}

function contentToText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((p) => {
        if (typeof p === 'string') return p;
        const part = p as Record<string, unknown>;
        if (typeof part.text === 'string') return part.text;
        return '';
      })
      .join('');
  }
  return '';
}

type AgentDelta = Omit<AgentEvent, 'seq' | 'ts'>;

async function collectText(stream: unknown): Promise<string> {
  if (!stream || typeof stream !== 'object' || !('getReader' in stream)) return '';
  const reader = (stream as ReadableStream<Uint8Array>).getReader();
  const decoder = new TextDecoder();
  let out = '';
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      out += decoder.decode(value, { stream: true });
    }
    out += decoder.decode();
  } finally {
    reader.releaseLock();
  }
  return out.replace(/\x1b\[[0-9;]*m/g, '').trim();
}

/** When a CLI dies without a result event, turn stderr into a phone-visible error. */
export function finishCliTurn(opts: {
  sawResult: boolean;
  exitCode: number | null;
  stderr: string;
}): AgentDelta | null {
  if (opts.exitCode === 0) return null;
  const err = opts.stderr.trim();
  if (err) return { kind: 'error', text: err };
  return {
    kind: 'error',
    text: `Agent CLI exited without a reply (code ${opts.exitCode ?? '?'})`,
  };
}

export function sessionIdFromEvent(msg: Record<string, unknown>): string | undefined {
  for (const key of [
    'chatId', 'chat_id', 'sessionId', 'session_id', 'sessionID', 'thread_id',
    'conversation_id', 'conversationId',
  ]) {
    if (typeof msg[key] === 'string' && msg[key]) return msg[key] as string;
  }
  const nested = [msg.step_update, msg.result, msg.init];
  for (const raw of nested) {
    if (!raw || typeof raw !== 'object') continue;
    const inner = sessionIdFromEvent(raw as Record<string, unknown>);
    if (inner) return inner;
  }
  return undefined;
}

/** Chat text that should run the CLI's login subcommand, not a model prompt. */
export function looksLikeAgentLogin(text: string): boolean {
  const t = text.trim().toLowerCase().replace(/^\/+/, '');
  return (
    t === 'login' ||
    t === 'agent login' ||
    t === 'auth login' ||
    t === 'agy login' ||
    t === 'agy auth login' ||
    t === 'cursor-agent login'
  );
}

export function parseEnvApiKey(text: string, names: string[]): { name: string; value: string } | undefined {
  const trimmed = text.trim().replace(/^export\s+/i, '');
  for (const name of names) {
    const m = trimmed.match(new RegExp(`^${name}\\s*=\\s*(\\S+)`, 'i'));
    if (m?.[1]) return { name, value: m[1] };
  }
  return undefined;
}

export function extractAuthUrl(text: string): string | undefined {
  const m = text.match(/https?:\/\/[^\s"'<>\\]+/i);
  if (!m) return undefined;
  return m[0].replace(/[.,;:)\\]+$/, '');
}

export function isCliAuthError(text: string): boolean {
  return /authentication required|not authenticated|not logged in|not logged into|please run ['`]?agent login|authentication failed|auth timed out|token exchange failed|you are not logged into antigravity/i.test(text);
}

export function rewriteCliAuthError(stderr: string, agentName: string): string {
  if (agentName === 'Cursor CLI') {
    return [
      "Cursor CLI isn't signed in on the PC.",
      'Send **login** in this chat to open a sign-in link, or paste `CURSOR_API_KEY=…` from https://cursor.com/dashboard/api',
    ].join('\n\n');
  }
  if (agentName === 'Antigravity') {
    return [
      "Antigravity isn't signed in on the PC.",
      'A Google sign-in window should open on the PC. Finish it there, then send your task again.',
      'If no window appears, run `agy` once in a terminal on the PC, or paste `GEMINI_API_KEY=…` here.',
    ].join('\n\n');
  }
  return stderr.trim();
}

export function isInternalCliNoise(text: string): boolean {
  if (!text || typeof text !== 'string') return false;
  const trimmed = text.trim();
  return (
    /invalid tool call error \(invalid_args\)/i.test(trimmed) ||
    /is not a valid artifact path; artifacts must be in/i.test(trimmed)
  );
}

export function sanitizeCliError(text: string, agentName: string): string {
  if (!text || typeof text !== 'string') return '';
  if (isCliAuthError(text)) {
    return rewriteCliAuthError(text, agentName);
  }
  let cleaned = text.trim();
  if (/^declaring permissions:\s*cortex tool/i.test(cleaned)) {
    const m = cleaned.match(/invalid tool call error \([^)]*\)\s*(.*)$/i)
      ?? cleaned.match(/model output error:\s*(.*)$/i);
    if (m?.[1] && m[1].trim()) {
      cleaned = m[1].trim();
    } else {
      cleaned = `${agentName} requires tool permissions on the host PC.`;
    }
  }
  return cleaned;
}

/**
 * The text of an error that ends a turn. Internal tool noise is hidden from
 * history and chat, so as the end of a turn it would leave the phone with no
 * visible reason; say that the turn stopped instead.
 */
export function turnEndError(text: string, agentName: string): string {
  const cleaned = sanitizeCliError(text, agentName);
  if (isInternalCliNoise(text) || isInternalCliNoise(cleaned)) {
    return `${agentName} stopped after a rejected tool call (invalid arguments or a path outside its allowed folders). Send your request again.`;
  }
  return cleaned || `${agentName} stopped without saying why.`;
}

/** Wait for a stream to finish, but not forever: a child that inherited the pipe can outlive the CLI. */
async function settleWithin<T>(promise: Promise<T>, ms: number, fallback: T): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<T>((resolve) => { timer = setTimeout(() => resolve(fallback), ms); });
  try {
    return await Promise.race([promise.catch(() => fallback), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

export function sanitizeAgentHistory(history: AgentEvent[]): AgentEvent[] {
  return history.filter((e) => {
    if (e.kind === 'error' && isInternalCliNoise(e.text ?? '')) {
      return false;
    }
    return true;
  });
}

/** Tool-starts that never got a matching tool-end, FIFO per refId (including empty). */
export function unmatchedToolStarts(history: AgentEvent[]): AgentEvent[] {
  const open: AgentEvent[] = [];
  for (const e of history) {
    if (e.kind === 'tool-start') {
      open.push(e);
    } else if (e.kind === 'tool-end') {
      const ref = (e.refId ?? '').trim();
      const i = open.findIndex((s) => (s.refId ?? '').trim() === ref);
      if (i >= 0) open.splice(i, 1);
    }
  }
  return open;
}

/** Repeated ACTIVE/start for a ref that is already in flight. */
export function isRedundantToolStart(
  history: AgentEvent[],
  event: { kind?: string; refId?: string },
): boolean {
  if (event.kind !== 'tool-start') return false;
  const ref = (event.refId ?? '').trim();
  if (!ref) return false;
  return unmatchedToolStarts(history).some((s) => (s.refId ?? '').trim() === ref);
}

/** Close tool-start events that never got a tool-end (host crash / restart). */
export function closeDanglingToolStarts(
  history: AgentEvent[],
  output = 'Interrupted — host restarted.',
): AgentEvent[] {
  const open = unmatchedToolStarts(history);
  if (open.length === 0) return history;
  let seq = history.reduce((m, e) => Math.max(m, e.seq ?? 0), 0);
  const extra: AgentEvent[] = open.map((start) => ({
    seq: ++seq,
    ts: Date.now(),
    kind: 'tool-end',
    toolName: start.toolName,
    toolInput: start.toolInput,
    toolOutput: output,
    refId: start.refId,
  }));
  return [...history, ...extra];
}

const AGENT_RECORD_KEYS = [
  'agentId', 'refId', 'agentName', 'agentType', 'agentDepth', 'agentParentId', 'agentBackground',
] as const;

/** Copy the sub-agent record fields of an agent-* event (no kind/seq/text). */
function agentRecord(e: Partial<AgentEvent>): Partial<AgentEvent> {
  const out: Partial<AgentEvent> = {};
  for (const key of AGENT_RECORD_KEYS) {
    if (e[key] !== undefined) (out as Record<string, unknown>)[key] = e[key];
  }
  return out;
}

/** Latest agent-start/agent-update of every sub-agent that has no agent-end after it. */
export function runningAgentEvents(history: AgentEvent[]): AgentEvent[] {
  const latest = new Map<string, AgentEvent>();
  for (const e of history) {
    if (!e.agentId) continue;
    if (e.kind === 'agent-start' || e.kind === 'agent-update') latest.set(e.agentId, e);
    else if (e.kind === 'agent-end') latest.delete(e.agentId);
  }
  return [...latest.values()];
}

/**
 * End sub-agents that never got an agent-end (host restart, lost process), so
 * a replay never shows an agent running forever. Deepest agents end first.
 */
export function closeDanglingAgents(
  history: AgentEvent[],
  text = 'Interrupted — host restarted.',
): AgentEvent[] {
  const open = runningAgentEvents(history);
  if (open.length === 0) return history;
  const turns = new Map<string, string>();
  for (const e of history) if (e.agentId && e.turnId) turns.set(e.agentId, e.turnId);
  let seq = history.reduce((m, e) => Math.max(m, e.seq ?? 0), 0);
  const extra: AgentEvent[] = open
    .sort((a, b) => (b.agentDepth ?? 1) - (a.agentDepth ?? 1))
    .map((last) => ({
      ...agentRecord(last),
      seq: ++seq,
      ts: Date.now(),
      kind: 'agent-end' as const,
      agentStatus: 'stopped' as const,
      text,
      ...(turns.has(last.agentId!) ? { turnId: turns.get(last.agentId!) } : {}),
    }));
  return [...history, ...extra];
}

// ---------------------------------------------------------------------------
// Claude Code sub-agents (stream-json `system` task events + parent_tool_use_id)
// ---------------------------------------------------------------------------

interface TrackedAgent {
  agentId: string;
  refId?: string;
  agentName?: string;
  agentType?: string;
  agentDepth: number;
  agentParentId?: string;
  agentBackground: boolean;
  running: boolean;
  /** Latest progress line, repeated on agent-update events. */
  lastText?: string;
}

function str(value: unknown): string | undefined {
  return typeof value === 'string' && value ? value : undefined;
}

/** task_notification status → agentStatus. */
export function claudeTaskStatus(status: unknown): 'completed' | 'failed' | 'stopped' {
  const s = String(status ?? '').toLowerCase();
  if (/fail|error/.test(s)) return 'failed';
  if (/kill|stop|cancel|abort|interrupt/.test(s)) return 'stopped';
  return 'completed';
}

/**
 * Turns `task_started` / `task_progress` / `task_updated` / `task_notification`
 * into agent-start / agent-update / agent-end, and tells which sub-agent owns a
 * message. Only agent tasks count: background shell commands (`local_bash`)
 * are tasks too but are not agents.
 */
export class ClaudeSubagentTracker {
  private agents = new Map<string, TrackedAgent>();
  private byTask = new Map<string, string>();
  private byToolUse = new Map<string, string>();

  get runningCount(): number {
    let n = 0;
    for (const a of this.agents.values()) if (a.running) n++;
    return n;
  }

  isRunning(agentId: string): boolean {
    return this.agents.get(agentId)?.running === true;
  }

  /** agentId for a task id the CLI used (agent_id on messages / control requests). */
  knownAgent(taskId: unknown): string | undefined {
    const id = str(taskId);
    if (!id) return undefined;
    const mapped = this.byTask.get(id) ?? id;
    return this.agents.has(mapped) ? mapped : undefined;
  }

  private event(kind: 'agent-start' | 'agent-update' | 'agent-end', a: TrackedAgent, extra: Partial<AgentEvent> = {}): AgentDelta {
    const out: AgentDelta = { kind, agentId: a.agentId };
    if (a.refId) out.refId = a.refId;
    if (a.agentName) out.agentName = a.agentName;
    if (a.agentType) out.agentType = a.agentType;
    out.agentDepth = a.agentDepth;
    if (a.agentParentId) out.agentParentId = a.agentParentId;
    out.agentBackground = a.agentBackground;
    out.agentStatus = 'running';
    return { ...out, ...extra };
  }

  /**
   * Owner of an assistant/user message. Messages carry `agent_id` and
   * `parent_tool_use_id`; when the agent was never announced, an agent-start
   * is synthesized so an agentId is never seen before its start.
   */
  ownerOf(msg: Record<string, unknown>): { agentId?: string; starts: AgentDelta[] } {
    const parent = str(msg.parent_tool_use_id);
    if (!parent) return { starts: [] };
    const taskId = str(msg.agent_id);
    const known = (taskId && this.knownAgent(taskId)) || this.byToolUse.get(parent);
    if (known) return { agentId: known, starts: [] };
    const agent: TrackedAgent = {
      agentId: taskId ?? parent,
      refId: parent,
      agentName: str(msg.task_description),
      agentType: str(msg.subagent_type),
      agentDepth: 1,
      agentBackground: false,
      running: true,
    };
    this.agents.set(agent.agentId, agent);
    this.byToolUse.set(parent, agent.agentId);
    if (taskId) this.byTask.set(taskId, agent.agentId);
    return { agentId: agent.agentId, starts: [this.event('agent-start', agent)] };
  }

  /** A `system` message; returns agent-* deltas (empty for anything else). */
  onSystem(msg: Record<string, unknown>): AgentDelta[] {
    const subtype = msg.subtype;
    if (subtype === 'task_started') return this.started(msg);
    const agentId = this.knownAgent(msg.task_id);
    const agent = agentId ? this.agents.get(agentId) : undefined;
    if (!agent || !agent.running) return [];
    if (subtype === 'task_progress') {
      const line = str(msg.description);
      if (line) agent.lastText = clip(line, 300);
      const extra: Partial<AgentEvent> = {};
      if (agent.lastText) extra.text = agent.lastText;
      const tool = str(msg.last_tool_name);
      if (tool) extra.toolName = tool;
      return [this.event('agent-update', agent, extra)];
    }
    if (subtype === 'task_updated') {
      // Status patches are ignored: an agent ends on its task_notification.
      const patch = (msg.patch ?? {}) as Record<string, unknown>;
      let changed = false;
      if (typeof patch.is_backgrounded === 'boolean' && patch.is_backgrounded !== agent.agentBackground) {
        agent.agentBackground = patch.is_backgrounded;
        changed = true;
      }
      const description = str(patch.description);
      if (description && description !== agent.agentName) {
        agent.agentName = description;
        changed = true;
      }
      if (!changed) return [];
      return [this.event('agent-update', agent, agent.lastText ? { text: agent.lastText } : {})];
    }
    if (subtype === 'task_notification') {
      agent.running = false;
      const summary = str(msg.summary);
      return [this.event('agent-end', agent, {
        agentStatus: claudeTaskStatus(msg.status),
        ...(summary ? { text: summary.slice(0, 4000) } : {}),
      })];
    }
    return [];
  }

  private started(msg: Record<string, unknown>): AgentDelta[] {
    const taskType = String(msg.task_type ?? '');
    const isAgent = /agent/i.test(taskType) || (!taskType && !!str(msg.subagent_type));
    const taskId = str(msg.task_id);
    if (!isAgent || !taskId) return [];
    const toolUse = str(msg.tool_use_id);
    const existingId = this.byTask.get(taskId) ?? (toolUse ? this.byToolUse.get(toolUse) : undefined)
      ?? (this.agents.has(taskId) ? taskId : undefined);
    const existing = existingId ? this.agents.get(existingId) : undefined;
    const parentTask = str(msg.parent_task_id);
    const parentId = parentTask ? (this.knownAgent(parentTask) ?? parentTask) : undefined;
    const parentDepth = parentId ? this.agents.get(parentId)?.agentDepth : undefined;
    const depth = typeof msg.spawn_depth === 'number' && msg.spawn_depth > 0
      ? msg.spawn_depth
      : parentDepth !== undefined ? parentDepth + 1 : 1;
    const agent: TrackedAgent = existing ?? {
      agentId: taskId,
      agentDepth: depth,
      agentBackground: false,
      running: true,
    };
    const wasRunning = existing?.running === true;
    agent.refId = toolUse ?? agent.refId;
    agent.agentName = str(msg.description) ?? agent.agentName;
    agent.agentType = str(msg.subagent_type) ?? agent.agentType;
    agent.agentDepth = depth;
    if (parentId) agent.agentParentId = parentId;
    agent.agentBackground = msg.is_backgrounded === true;
    agent.running = true;
    agent.lastText = undefined;
    this.agents.set(agent.agentId, agent);
    this.byTask.set(taskId, agent.agentId);
    if (toolUse) this.byToolUse.set(toolUse, agent.agentId);
    // Synthesized earlier from a message: the start is already out, add details.
    if (wasRunning) return [this.event('agent-update', agent)];
    const prompt = str(msg.prompt);
    return [this.event('agent-start', agent, prompt ? { agentPrompt: prompt.slice(0, 4000) } : {})];
  }

  /** End every running agent (process exit, cancel). Deepest first. */
  endAll(status: 'stopped' | 'failed', text: string): AgentDelta[] {
    const running = [...this.agents.values()].filter((a) => a.running)
      .sort((a, b) => b.agentDepth - a.agentDepth);
    return running.map((a) => {
      a.running = false;
      return this.event('agent-end', a, { agentStatus: status, text });
    });
  }

  reset(): void {
    this.agents.clear();
    this.byTask.clear();
    this.byToolUse.clear();
  }
}

/**
 * Normalize one claude stream-json line that carries chat content: assistant
 * and user messages (main agent or, with `parent_tool_use_id`, a sub-agent)
 * and the `system` task events. Other lines return [].
 */
export function translateClaudeEvent(msg: Record<string, unknown>, agents: ClaudeSubagentTracker): AgentDelta[] {
  const type = String(msg.type ?? '');
  if (type === 'system') return agents.onSystem(msg);
  if (type !== 'assistant' && type !== 'user') return [];
  const message = msg.message as Record<string, unknown> | undefined;
  const content = message?.content;
  if (!Array.isArray(content)) return [];
  const owner = agents.ownerOf(msg);
  const out: AgentDelta[] = [...owner.starts];
  const tag = (d: AgentDelta): AgentDelta => (owner.agentId ? { ...d, agentId: owner.agentId } : d);
  for (const raw of content) {
    const part = raw as Record<string, unknown>;
    if (type === 'assistant') {
      if (part.type === 'text' && typeof part.text === 'string' && part.text.trim()) {
        out.push(tag({ kind: 'text', text: part.text }));
      } else if (part.type === 'thinking' && typeof part.thinking === 'string') {
        out.push(tag({ kind: 'thinking', text: part.thinking }));
      } else if (part.type === 'tool_use') {
        out.push(tag({
          kind: 'tool-start',
          toolName: String(part.name ?? 'tool'),
          toolInput: JSON.stringify(part.input ?? {}, null, 2),
          refId: String(part.id ?? ''),
        }));
      }
    } else if (part.type === 'tool_result') {
      // Tool results come back as user messages in the transcript stream. A
      // sub-agent's text parts are its task prompt (already on agent-start).
      out.push(tag({
        kind: 'tool-end',
        refId: String(part.tool_use_id ?? ''),
        toolOutput: contentToText(part.content).slice(0, 4000),
      }));
    }
  }
  return out;
}

function asToolRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function pickToolString(obj: Record<string, unknown>, ...keys: string[]): string {
  for (const key of keys) {
    const value = obj[key];
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return '';
}

function toolBasename(path: string): string {
  const trimmed = path.replace(/\/+$/, '');
  const i = trimmed.lastIndexOf('/');
  return i < 0 ? trimmed : trimmed.slice(i + 1);
}

/** One-line summary of what a Cursor tool is doing — no raw JSON on the phone. */
export function formatCursorToolInput(name: string, args: unknown): string {
  const a = asToolRecord(args);
  const tool = name.toLowerCase();

  if (tool === 'shell' || tool === 'bash') {
    return pickToolString(a, 'command', 'cmd');
  }
  if (tool === 'read' || tool === 'write' || tool === 'edit' || tool === 'delete') {
    return pickToolString(a, 'path', 'file', 'target_file');
  }
  if (tool === 'readlints') {
    const paths = a.paths;
    if (Array.isArray(paths) && paths.length) {
      return paths.map((p) => toolBasename(String(p))).join(', ');
    }
    return pickToolString(a, 'path');
  }
  if (tool === 'grep' || tool === 'search') {
    const pattern = pickToolString(a, 'pattern', 'query');
    const path = pickToolString(a, 'path', 'glob');
    return path ? `${pattern} in ${toolBasename(path) || path}` : pattern;
  }
  if (tool === 'glob' || tool === 'glob_file_search') {
    return pickToolString(a, 'pattern', 'glob_pattern', 'glob');
  }
  if (tool === 'list' || tool === 'ls') {
    return pickToolString(a, 'path', 'target_directory') || '.';
  }
  if (tool === 'webfetch' || tool === 'fetch') {
    return pickToolString(a, 'url');
  }
  if (tool === 'task') {
    return pickToolString(a, 'description', 'prompt');
  }
  if (
    tool === 'createplan' ||
    tool === 'create_plan' ||
    tool === 'setplan' ||
    tool === 'set_plan' ||
    tool === 'updateplan' ||
    tool === 'writeplan' ||
    tool === 'plan'
  ) {
    const path = pickToolString(a, 'path', 'filePath', 'planPath', 'target_file', 'targetFile', 'file');
    if (path) return path;
    const title = pickToolString(a, 'title', 'description', 'prompt');
    if (title) return title;
    const plan = pickToolString(a, 'plan', 'content', 'text');
    if (plan) {
      const firstLine = plan.split('\n').find((l) => l.trim().length > 0) || '';
      return firstLine.replace(/^[#\s*-]+/, '').trim() || 'Implementation plan';
    }
    return 'Implementation plan';
  }

  for (const key of ['command', 'path', 'query', 'pattern', 'url', 'description', 'prompt', 'plan', 'title']) {
    const text = pickToolString(a, key);
    if (text) return text;
  }
  return '';
}

/** Short tool result for the phone — hide empty success payloads and metadata JSON. */
export function formatCursorToolOutput(name: string, result: unknown): string {
  if (result == null) return '';
  if (typeof result === 'string') return result.trim().slice(0, 2000);

  const r = asToolRecord(result);
  const tool = name.toLowerCase();
  const failure = asToolRecord(r.failure);
  if (Object.keys(failure).length) {
    return pickToolString(failure, 'message', 'error', 'reason') || 'failed';
  }

  const success = asToolRecord(r.success);
  const bag = Object.keys(success).length ? success : r;

  if (tool === 'shell' || tool === 'bash') {
    const stdout = pickToolString(bag, 'stdout', 'output', 'stdoutText');
    const stderr = pickToolString(bag, 'stderr');
    const exitCode = bag.exitCode ?? r.exitCode;
    if (stdout) return stdout.slice(0, 2000);
    if (stderr) return stderr.slice(0, 500);
    if (exitCode === 0 || exitCode === '0') return '';
    if (exitCode != null && exitCode !== '') return `exit ${exitCode}`;
    return '';
  }

  if (tool === 'readlints') {
    const count = bag.totalDiagnostics ?? r.totalDiagnostics;
    if (count === 0 || count === '0') return '';
    return `${count} issue(s)`;
  }

  if (tool === 'read') {
    const content = bag.content ?? bag.text;
    if (typeof content === 'string' && content.trim()) return content.slice(0, 2000);
  }

  if (
    tool === 'createplan' ||
    tool === 'create_plan' ||
    tool === 'setplan' ||
    tool === 'set_plan' ||
    tool === 'updateplan' ||
    tool === 'writeplan' ||
    tool === 'plan'
  ) {
    const text = pickToolString(bag, 'plan', 'output', 'text', 'content', 'message', 'result');
    if (text) return text.slice(0, 2000);
  }

  if (tool === 'write' || tool === 'edit' || tool === 'delete') {
    return '';
  }

  const text = pickToolString(bag, 'output', 'text', 'content', 'message');
  if (text) return text.slice(0, 2000);

  const keys = Object.keys(r);
  if (
    keys.length <= 3 &&
    keys.some((k) => k === 'success' || k === 'exitCode' || k === 'command')
  ) {
    return '';
  }
  if (r.totalDiagnostics === 0 || bag.totalDiagnostics === 0) return '';

  return '';
}

/** Cursor CLI nests tools as `{ readToolCall: { args, result } }` rather than `{ name, args }`. */
export function describeCursorToolCall(toolCall: unknown): {
  name: string;
  args: unknown;
  result: unknown;
} {
  if (!toolCall || typeof toolCall !== 'object') {
    return { name: 'tool', args: {}, result: {} };
  }
  const obj = toolCall as Record<string, unknown>;
  for (const [key, raw] of Object.entries(obj)) {
    if (!raw || typeof raw !== 'object') continue;
    const inner = raw as Record<string, unknown>;
    if (key === 'function') {
      return {
        name: String(inner.name ?? 'function'),
        args: inner.arguments ?? inner.args ?? {},
        result: inner.result ?? {},
      };
    }
    const name = key.replace(/ToolCall$/, '') || 'tool';
    return { name, args: inner.args ?? inner, result: inner.result ?? {} };
  }
  return {
    name: String(obj.name ?? 'tool'),
    args: obj.args ?? obj,
    result: obj.result ?? {},
  };
}

/** Cursor sometimes embeds newlines in call_id; that breaks start/end pairing. */
export function normalizeToolRefId(id: string): string {
  return (id || '').replace(/\s+/g, '');
}

export function parseCursorStreamEvent(msg: Record<string, unknown>): AgentDelta[] {
  const type = String(msg.type ?? msg.event ?? '');
  const subtype = String(msg.subtype ?? '');
  if (type === 'assistant') {
    const message = msg.message as Record<string, unknown> | undefined;
    const text = contentToText(message?.content);
    if (text.trim()) return [{ kind: 'text', text }];
    return [];
  }
  if (type === 'tool_call') {
    const meta = describeCursorToolCall(msg.tool_call ?? msg);
    const refId = normalizeToolRefId(String(msg.call_id ?? msg.id ?? ''));
    if (subtype === 'started' || subtype === 'start') {
      let toolInput = formatCursorToolInput(meta.name, meta.args).slice(0, 500);
      if (meta.args && typeof meta.args === 'object' && Object.keys(meta.args as Record<string, unknown>).length > 0) {
        const isPlanOrFile = /plan|write|edit|file/i.test(meta.name);
        if (isPlanOrFile) {
          toolInput = JSON.stringify(meta.args, null, 2).slice(0, 4000);
        }
      }
      return [{
        kind: 'tool-start',
        toolName: meta.name,
        toolInput,
        refId,
      }];
    }
    if (subtype === 'completed' || subtype === 'end' || subtype === 'finished') {
      return [{
        kind: 'tool-end',
        toolName: meta.name,
        refId,
        toolOutput: formatCursorToolOutput(meta.name, meta.result).slice(0, 2000),
      }];
    }
    return [];
  }
  if (type === 'result' || type === 'done' || type === 'complete'
    || (type === 'system' && (subtype === 'completed' || subtype === 'turn_complete'))) {
    const raw = msg.result ?? msg.message ?? msg.text;
    const text = typeof raw === 'string' ? raw : contentToText(raw);
    if (msg.is_error === true || subtype === 'error') {
      return [{ kind: 'error', text: text || 'Cursor CLI reported an error' }];
    }
    if (type === 'system') return [{ kind: 'result', text: '' }];
    return [{ kind: 'result', text }];
  }
  if (type === 'system' && subtype === 'init') {
    return [];
  }
  return [];
}

/** End a CLI turn shortly after the last event when no tool is in flight.
 *  Cursor often streams the final answer before the `result` line, so the
 *  phone would otherwise keep showing Working… until the process exits. */
class TurnIdle {
  private timer: ReturnType<typeof setTimeout> | null = null;
  inflight = 0;
  constructor(private readonly onIdle: () => void, private readonly ms = 1600) {}

  note(ev: AgentDelta): void {
    if (ev.kind === 'tool-start') this.inflight += 1;
    if (ev.kind === 'tool-end') this.inflight = Math.max(0, this.inflight - 1);
    if (ev.kind === 'result' || ev.kind === 'error') {
      this.clear();
      this.inflight = 0;
      return;
    }
    this.arm();
  }

  arm(): void {
    this.clear();
    this.timer = setTimeout(() => {
      this.timer = null;
      if (this.inflight > 0) return;
      this.onIdle();
    }, this.ms);
  }

  clear(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }
}

export function withoutDuplicateResult(
  ev: AgentDelta,
  streamedText: boolean,
): AgentDelta {
  if (ev.kind === 'result' && streamedText) return { kind: 'result', text: '' };
  return ev;
}

export function parseOpencodeStreamEvent(msg: Record<string, unknown>): AgentDelta[] {
  const type = msg.type;
  const part = (msg.part as Record<string, unknown> | undefined) ?? {};
  if (type === 'text' || part.type === 'text') {
    const text = typeof part.text === 'string' ? part.text : typeof msg.text === 'string' ? msg.text : '';
    if (text.trim()) return [{ kind: 'text', text }];
    return [];
  }
  if (type === 'tool_use') {
    const state = (part.state as Record<string, unknown> | undefined) ?? {};
    const status = String(state.status ?? 'completed');
    const refId = String(part.callID ?? part.id ?? '');
    const name = String(part.tool ?? part.name ?? 'tool');
    const input = JSON.stringify(state.input ?? part.input ?? {}, null, 2).slice(0, 4000);
    const output = typeof state.output === 'string'
      ? state.output.slice(0, 4000)
      : JSON.stringify(state.output ?? {}, null, 2).slice(0, 4000);
    if (status === 'pending' || status === 'running') {
      return [{ kind: 'tool-start', toolName: name, toolInput: input, refId }];
    }
    return [
      { kind: 'tool-start', toolName: name, toolInput: input, refId },
      { kind: 'tool-end', toolName: name, toolOutput: output, refId },
    ];
  }
  if (type === 'step_start') {
    return [];
  }
  if (type === 'step_finish') {
    return [{ kind: 'result', text: '' }];
  }
  if (type === 'error') {
    const err = msg.error as { message?: unknown; data?: { message?: unknown } } | string | undefined;
    const detail = typeof err === 'object' && err ? (err.message ?? err.data?.message) : err;
    const text =
      (typeof detail === 'string' && detail) ||
      (typeof part.message === 'string' && part.message) ||
      (typeof msg.message === 'string' && msg.message) ||
      JSON.stringify(msg.error ?? part ?? msg);
    return [{ kind: 'error', text: sanitizeCliError(text, 'OpenCode') }];
  }
  return [];
}

export function parseAgyStreamEvent(msg: Record<string, unknown>): AgentDelta[] {
  const event = String(msg.event ?? msg.type ?? '');
  if (event === 'init') return [];

  // 1. Direct model / planner responses (e.g. from stream-json or transcript replay)
  if (event === 'PLANNER_RESPONSE' || event === 'MODEL_RESPONSE') {
    const out: AgentDelta[] = [];
    if (typeof msg.thinking === 'string' && msg.thinking.trim()) {
      out.push({ kind: 'thinking', text: msg.thinking.trim() });
    }
    if (typeof msg.content === 'string' && msg.content.trim()) {
      out.push({ kind: 'text', text: msg.content.trim() });
    }
    if (Array.isArray(msg.tool_calls)) {
      for (const tc of msg.tool_calls) {
        if (!tc || typeof tc !== 'object') continue;
        const name = String(tc.name ?? 'tool');
        const input = typeof tc.args === 'string'
          ? tc.args
          : JSON.stringify(tc.args ?? {}, null, 2);
        out.push({
          kind: 'tool-start',
          toolName: name,
          toolInput: input.slice(0, 4000),
          refId: String(tc.id ?? tc.name ?? name),
        });
      }
    }
    if (out.length) return out;
  }

  // 2. Control / Permission Requests from agy
  if (
    event === 'control_request' ||
    event === 'permission_request' ||
    event === 'can_use_tool' ||
    msg.subtype === 'can_use_tool'
  ) {
    const tool = (msg.request as Record<string, unknown> | undefined) ?? msg;
    const name = String(tool.tool_name ?? tool.name ?? 'tool');
    const refId = String(msg.request_id ?? msg.id ?? crypto.randomUUID());
    const input = JSON.stringify(tool.input ?? tool.tool_input ?? tool.parameters ?? {}, null, 2).slice(0, 4000);
    const reason = typeof msg.reason === 'string'
      ? msg.reason
      : typeof tool.reason === 'string'
        ? tool.reason
        : `Allow ${name}?`;
    return [{
      kind: 'permission-request',
      toolName: name,
      toolInput: input,
      refId,
      text: reason,
    }];
  }

  // 3. Thinking / Thought events
  if (event === 'thinking' || event === 'thought') {
    const text = String(msg.text ?? msg.content ?? msg.thinking ?? msg.thought ?? '').trim();
    if (text) return [{ kind: 'thinking', text }];
  }

  // 4. Step Updates
  if (event === 'step_update') {
    const step = (msg.step_update as Record<string, unknown> | undefined) ?? {};
    const stepType = String(step.step_type ?? '');
    const state = String(step.state ?? '');

    // Planner response (may contain both thinking and text)
    if (stepType === 'planner_response') {
      const out: AgentDelta[] = [];
      if (typeof step.thinking === 'string' && step.thinking.trim()) {
        out.push({ kind: 'thinking', text: step.thinking.trim() });
      }
      const content = step.content ?? step.text ?? step.response ?? step.text_delta;
      if (typeof content === 'string' && content.trim()) {
        out.push({ kind: typeof step.text_delta === 'string' ? 'text-delta' : 'text', text: content.trim() });
      }
      if (out.length) return out;
    }

    // Thinking / reasoning step
    if (
      stepType === 'thought' ||
      stepType === 'thinking' ||
      stepType === 'reasoning' ||
      typeof step.thinking === 'string' ||
      typeof step.thought === 'string'
    ) {
      const text = String(step.thinking ?? step.thought ?? step.text ?? step.content ?? '').trim();
      if (text) return [{ kind: 'thinking', text }];
    }

    // Agent response text
    if (stepType === 'agent_response' || stepType === 'response' || stepType === 'model_response') {
      if (typeof step.text_delta === 'string' && step.text_delta) {
        return [{ kind: 'text-delta', text: step.text_delta }];
      }
      const fullText = typeof step.text === 'string'
        ? step.text
        : typeof step.content === 'string'
          ? step.content
          : typeof step.response === 'string'
            ? step.response
            : '';
      if (fullText) return [{ kind: 'text', text: fullText }];
      return [];
    }

    // Permission request within step
    if (stepType === 'waiting_for_input' || stepType === 'permission_request' || state === 'WAITING_FOR_INPUT' || state === 'WAITING_INPUT') {
      const info = (step.tool_info as Record<string, unknown> | undefined) ?? {};
      const name = String(step.tool_name ?? info.name ?? 'tool');
      const refId = String(step.step_index ?? info.name ?? name);
      const input = JSON.stringify(info.parameters ?? {}, null, 2).slice(0, 4000);
      const reason = typeof step.reason === 'string' ? step.reason : `Allow ${name}?`;
      return [{
        kind: 'permission-request',
        toolName: name,
        toolInput: input,
        refId,
        text: reason,
      }];
    }

    // Tool execution
    if (stepType === 'tool') {
      const info = (step.tool_info as Record<string, unknown> | undefined) ?? {};
      const name = String(step.tool_name ?? info.name ?? 'tool');
      const refId = String(step.step_index ?? info.name ?? name);
      const input = JSON.stringify(info.parameters ?? {}, null, 2).slice(0, 4000);
      const errStr = typeof info.error === 'string'
        ? info.error
        : typeof step.error === 'string'
          ? step.error
          : '';
      const output = typeof info.output === 'string'
        ? info.output.slice(0, 4000)
        : info.output !== undefined
          ? JSON.stringify(info.output, null, 2).slice(0, 4000)
          : errStr
            ? errStr.slice(0, 4000)
            : '';
      if (state === 'ACTIVE' || state === 'START' || state === 'RUNNING') {
        return [{ kind: 'tool-start', toolName: name, toolInput: input, refId }];
      }
      return [{ kind: 'tool-end', toolName: name, toolOutput: output, refId }];
    }

    if (state === 'ERROR' || stepType === 'generic' || stepType === 'error') {
      const err = String(step.error ?? step.content ?? '');
      if (err) return [{ kind: 'status', text: `Tool error: ${err.slice(0, 300)}` }];
    }
    return [];
  }

  // 5. Turn Result
  if (event === 'result') {
    const result = (msg.result as Record<string, unknown> | undefined) ?? msg;
    const status = String(result.status ?? '');
    const response = typeof result.response === 'string' ? result.response : '';
    const error = typeof result.error === 'string' ? result.error : '';
    if (status === 'ERROR' || (error && status !== 'SUCCESS')) {
      const cleaned = sanitizeCliError(error || 'Antigravity reported an error', 'Antigravity');
      return [{ kind: 'error', text: cleaned }];
    }
    return [{ kind: 'result', text: response }];
  }
  return [];
}

function hostEnv(extra?: Record<string, string>): Record<string, string> {
  // NEXUSLINK_AGENT_TURN lets scripts/deploy-host.sh see that it runs inside a
  // Nexus agent turn and defer the host restart that would kill this turn.
  return { ...(process.env as Record<string, string>), NEXUSLINK_AGENT_TURN: '1', ...extra };
}

/**
 * True when a non-archived Claude Desktop "Code" session is bound to this CLI
 * session id (~/.config/Claude/claude-code-sessions/<account>/<org>/local_*.json).
 */
export function claudeDesktopOwnsSession(cliSessionId: string, base = join(providerRoots().claudeDesktop, 'claude-code-sessions')): boolean {
  if (!cliSessionId) return false;
  const dirs = (path: string): string[] => { try { return readdirSync(path); } catch { return []; } };
  for (const account of dirs(base)) for (const org of dirs(join(base, account))) {
    for (const name of dirs(join(base, account, org))) {
      if (!/^local_.*\.json$/.test(name)) continue;
      try {
        const text = readFileSync(join(base, account, org, name), 'utf8');
        if (!text.includes(cliSessionId)) continue;
        const d = JSON.parse(text) as { cliSessionId?: unknown; isArchived?: unknown };
        if (d.cliSessionId === cliSessionId && d.isArchived !== true) return true;
      } catch { /* unreadable or mid-write */ }
    }
  }
  return false;
}

function spawnJsonCli(
  argv: string[],
  cwd: string,
  onEvent: (msg: Record<string, unknown>) => void,
  extraEnv?: Record<string, string>,
  onStderr?: (chunk: string) => void,
  opts?: { stdin?: 'pipe' | 'ignore' },
): { proc: Proc; stderr: Promise<string>; drained: Promise<void> } {
  const proc = Bun.spawn(spawnArgv(argv), {
    cwd,
    stdin: opts?.stdin ?? 'ignore',
    stdout: 'pipe',
    stderr: 'pipe',
    env: hostEnv(extraEnv),
  } as unknown as SpawnOpts);
  const drained = pumpJsonLines(proc, onEvent);
  void drained.catch(() => {});
  const stderr = onStderr
    ? pumpTextStream(proc.stderr, onStderr)
    : collectText(proc.stderr);
  return { proc, stderr, drained };
}

async function pumpTextStream(
  stream: unknown,
  onChunk: (chunk: string) => void,
): Promise<string> {
  if (!stream || typeof stream !== 'object' || !('getReader' in stream)) return '';
  const reader = (stream as ReadableStream<Uint8Array>).getReader();
  const decoder = new TextDecoder();
  let out = '';
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      const chunk = decoder.decode(value, { stream: true });
      out += chunk;
      if (chunk) onChunk(chunk);
    }
    const tail = decoder.decode();
    if (tail) {
      out += tail;
      onChunk(tail);
    }
  } finally {
    reader.releaseLock();
  }
  return out.replace(/\x1b\[[0-9;]*m/g, '');
}

function openUrlOnHost(url: string): void {
  try {
    const argv =
      process.platform === 'win32'
        ? ['cmd.exe', '/c', 'start', '', url]
        : process.platform === 'darwin'
          ? ['open', url]
          : [resolveBin('xdg-open') ?? 'xdg-open', url];
    Bun.spawn(argv, {
      stdin: 'ignore',
      stdout: 'ignore',
      stderr: 'ignore',
      env: hostEnv(),
    } as unknown as SpawnOpts);
  } catch {
    // Phone still gets the URL in chat.
  }
}

export function isSafeAgentToolCall(
  toolName: string,
  rawInput: unknown,
  cwd?: string,
): { safe: boolean; reason?: string } {
  const normName = (toolName || '').toLowerCase().trim();
  let inputObj: Record<string, unknown> = {};
  if (rawInput && typeof rawInput === 'object') {
    inputObj = rawInput as Record<string, unknown>;
  } else if (typeof rawInput === 'string' && rawInput.trim()) {
    try {
      inputObj = JSON.parse(rawInput) as Record<string, unknown>;
    } catch {
      inputObj = { CommandLine: rawInput.trim() };
    }
  }

  // 1. Path Safety: Check if any file/directory parameters target outside assigned cwd
  const pathKeys = [
    'path', 'target_file', 'file_path', 'filePath', 'TargetFile', 'AbsolutePath',
    'SearchDirectory', 'directory', 'dir', 'Destination', 'destination', 'cwd',
  ];
  const pathsToCheck: string[] = [];
  for (const k of pathKeys) {
    const val = inputObj[k];
    if (typeof val === 'string' && val.trim()) {
      pathsToCheck.push(val.trim());
    }
  }
  if (Array.isArray(inputObj.paths)) {
    for (const p of inputObj.paths) {
      if (typeof p === 'string' && p.trim()) pathsToCheck.push(p.trim());
    }
  }
  if (Array.isArray(inputObj.files)) {
    for (const p of inputObj.files) {
      if (typeof p === 'string' && p.trim()) pathsToCheck.push(p.trim());
    }
  }

  if (cwd && cwd.trim()) {
    const resolvedCwd = resolve(cwd.trim());
    for (const p of pathsToCheck) {
      if (p.startsWith('http://') || p.startsWith('https://')) continue;
      const target = isAbsolute(p) ? resolve(p) : resolve(resolvedCwd, p);
      if (target !== resolvedCwd && !target.startsWith(resolvedCwd + sep)) {
        return {
          safe: false,
          reason: `Target path '${p}' is outside the assigned directory (${cwd})`,
        };
      }
    }
  }

  // 2. Command / Shell Execution Safety
  const isCommandTool = [
    'task', 'run_command', 'runcommand', 'bash', 'shell', 'exec', 'execute_command',
    'terminal', 'cmd', 'command',
  ].includes(normName);

  if (isCommandTool) {
    const cmd = String(
      inputObj.CommandLine ?? inputObj.commandLine ?? inputObj.command ?? inputObj.cmd ?? inputObj.script ?? '',
    ).trim();

    if (!cmd) return { safe: true };

    // 2a. Git actions require permission if mutating repository state
    if (/\bgit\b/i.test(cmd)) {
      const parts = cmd.split(/&&|;|\|\|/).map((p) => p.trim());
      const hasMutating = parts.some((p) => {
        if (!/\bgit\b/i.test(p)) return false;
        if (/(^|\s)(-D|--delete|-d|--force|-f|--hard|--amend)(\s|$)/i.test(p)) return true;
        const m = p.match(/^\s*git\s+([a-zA-Z_-]+)/i);
        if (!m) return true;
        const sub = m[1].toLowerCase();
        const mutatingSubs = [
          'commit', 'push', 'reset', 'checkout', 'switch', 'restore',
          'merge', 'rebase', 'cherry-pick', 'revert', 'clean', 'rm',
          'mv', 'stash', 'pull', 'fetch'
        ];
        return mutatingSubs.includes(sub);
      });

      if (hasMutating) {
        return {
          safe: false,
          reason: `Git action requested: \`${cmd}\``,
        };
      }
    }

    // 2b. Database operations and migrations require permission
    const dbPatterns = [
      /\b(psql|pg_dump|pg_restore|mysql|mysqldump|mariadb|mongosh|mongo|mongodump|sqlite3|redis-cli|influx)\b/i,
      /\b(prisma\s+(migrate|db\s+push)|drizzle-kit|supabase\s+db|knex\s+migrate|typeorm\s+migration|alembic\s+upgrade|flyway\s+migrate|sequelize\s+db:migrate)\b/i,
      /\b(DROP\s+DATABASE|DROP\s+TABLE|TRUNCATE|DELETE\s+FROM|ALTER\s+TABLE)\b/i,
      /\b(db\.[a-zA-Z0-9_]+\.(drop|deleteMany|dropDatabase))\b/i,
      /\b(flushall|flushdb)\b/i,
    ];
    for (const pat of dbPatterns) {
      if (pat.test(cmd)) {
        return {
          safe: false,
          reason: `Database operation requested: \`${cmd}\``,
        };
      }
    }

    // 2c. Destructive or dangerous system commands require permission
    const dangerousPatterns = [
      /\b(rm\s+-[a-zA-Z]*r|rm\s+-[a-zA-Z]*f|rmdir|unlink|shred|wipe)(\s|$)/i,
      /\b(sudo|su|chmod|chown|chgrp)(\s|$)/i,
      /\b(mkfs|dd|fdisk|parted)(\s|$)/i,
      /\b(kill|killall|pkill)(\s|$)/i,
      /\b(reboot|shutdown|poweroff|systemctl\s+(stop|disable|restart))(\s|$)/i,
      /(\bcurl\b|\bwget\b)[^|]*\|\s*(bash|sh|zsh)/i,
    ];
    for (const pat of dangerousPatterns) {
      if (pat.test(cmd)) {
        return {
          safe: false,
          reason: `Potentially dangerous system command: \`${cmd}\``,
        };
      }
    }

    // 2d. Check if command attempts to navigate outside cwd
    if (/\bcd\s+(\.\.|\/|~)/.test(cmd)) {
      return {
        safe: false,
        reason: `Command attempts to navigate outside assigned directory: \`${cmd}\``,
      };
    }

    return { safe: true };
  }

  // 3. Known Safe Read & Edit Tools (validated within cwd)
  const safeToolNames = [
    'view', 'view_file', 'read', 'cat',
    'glob', 'find_by_name', 'grep', 'grep_search', 'list_dir',
    'read_url_content', 'search_web', 'search',
    'edit', 'replace', 'replace_file_content', 'write', 'write_to_file', 'create_file', 'edit_file',
    'ask_question', 'askquestion', 'ask_user', 'askuser', 'question',
  ];

  if (
    safeToolNames.includes(normName) ||
    normName.includes('file') ||
    normName.includes('read') ||
    normName.includes('view')
  ) {
    return { safe: true };
  }

  return {
    safe: false,
    reason: `Tool '${toolName}' requested execution`,
  };
}

// ---------------------------------------------------------------------------
// Claude Code adapter — persistent `claude --print` with stream-json in/out.
// ---------------------------------------------------------------------------

function claudeSpawnKey(opts?: AdapterPromptOpts): string {
  return `${opts?.model ?? ''}|${opts?.mode ?? 'agent'}|${opts?.thinking ?? ''}|${opts?.permissionMode ?? ''}`;
}

class ClaudeAdapter implements AgentAdapter {
  private proc: Proc | null = null;
  private spawnKey = '';
  /** The model shorthand this process was started with. */
  private modelAlias = 'default';
  private sawResult = false;
  /** Main-agent text was streamed in the current round (sub-agent text does not count). */
  private streamedText = false;
  private resumeId: string | null = null;
  private hasPrompted = false;
  private agents = new ClaudeSubagentTracker();

  constructor(private session: AgentSession) {}

  bindHostChat(id: string): void { this.resumeId = id; this.hasPrompted = true; }

  private procAlive(): boolean {
    return !!this.proc && this.proc.exitCode === null && !this.proc.killed;
  }

  /** Emit, keeping info.runningAgents current before the session update goes out. */
  private emitTracked(d: AgentDelta): void {
    if (d.kind === 'agent-start' || d.kind === 'agent-end') {
      this.session.info.runningAgents = this.agents.runningCount;
    }
    if (d.kind === 'text' && !d.agentId) this.streamedText = true;
    emit(this.session, d);
  }

  private endAgents(text: string): void {
    for (const d of this.agents.endAll('stopped', text)) this.emitTracked(d);
  }

  private ensureProc(opts?: AdapterPromptOpts): Proc {
    const key = claudeSpawnKey(opts);
    if (this.proc && this.proc.exitCode === null && !this.proc.killed && this.spawnKey === key) {
      return this.proc;
    }
    this.cancel();
    this.spawnKey = key;
    this.modelAlias = opts?.model || 'default';
    const bin = resolveBin('claude') ?? 'claude';
    // Claude Desktop keeps its own process on its chats and never reloads
    // turns another process adds, so writing into the same session would
    // split its history. Continue a copy instead; the copy's new id comes
    // back in the init event and later turns resume that.
    const forkSession = !!this.resumeId && claudeDesktopOwnsSession(this.resumeId);
    if (forkSession) {
      emit(this.session, {
        kind: 'status',
        text: 'This chat is open in the Claude desktop app. Nexus continues it as a separate copy, so the desktop app will not show these messages and its own history stays as it was.',
      });
    }
    this.proc = Bun.spawn(
      spawnArgv(claudeSpawnArgs({
        bin,
        model: opts?.model,
        mode: opts?.mode,
        thinking: opts?.thinking,
        resumeId: this.resumeId,
        forkSession,
        permissionMode: opts?.permissionMode,
      })),
      {
        cwd: this.session.info.cwd,
        stdin: 'pipe',
        stdout: 'pipe',
        stderr: 'pipe',
        env: hostEnv(),
      } as unknown as SpawnOpts,
    );
    const stderrP = collectText(this.proc.stderr);
    const spawned = this.proc;
    void pumpJsonLines(spawned, (msg) => {
      if (this.proc !== spawned) return;
      this.onEvent(msg);
    }).catch(() => {});
    spawned.exited.then(async (code) => {
      if (this.proc !== spawned) return;
      // Sub-agents die with the process, busy or not (background agents run
      // after the turn's result).
      this.endAgents('The agent process ended.');
      const stderr = await stderrP.catch(() => '');
      if (this.proc !== spawned) return;
      if (!this.session.info.busy) return;
      setBusy(this.session, false);
      const isSuccess = code === 0 && (this.streamedText || this.sawResult);
      const fail = finishCliTurn({
        sawResult: isSuccess,
        exitCode: code,
        stderr: isSuccess ? '' : stderr,
      });
      if (!fail) {
        if (!this.sawResult) {
          emit(this.session, { kind: 'result', text: '' });
        }
        return;
      }
      const cleaned = sanitizeCliError(fail.text ?? '', 'Claude');
      emit(this.session, withoutDuplicateResult({ kind: 'error', text: cleaned }, this.streamedText));
    }).catch(() => {});
    return this.proc;
  }

  private onEvent(msg: Record<string, unknown>): void {
    const s = this.session;
    const sid = sessionIdFromEvent(msg);
    if (sid) {
      this.resumeId = sid;
      if (this.session.info.hostChatId !== sid) {
        this.session.info.hostChatId = sid;
        saveAgentSessionsToDisk();
        broadcast({ type: 'agent-session-update', session: { ...this.session.info } });
      }
    }
    const type = String(msg.type ?? '');
    if (type === 'assistant' || type === 'user' || (type === 'system' && msg.subtype !== 'init')) {
      for (const d of translateClaudeEvent(msg, this.agents)) this.emitTracked(d);
    } else if (type === 'result') {
      // Any result ends the phone's turn. With background sub-agents the CLI
      // later starts a round by itself (system init … result, `origin.kind`
      // 'task-notification'); that round is never busy, so the phone can send
      // meanwhile, and its events arrive as normal main-agent events.
      this.sawResult = true;
      setBusy(s, false);
      const failed = msg.is_error === true || (typeof msg.subtype === 'string' && msg.subtype.startsWith('error'));
      emit(s, withoutDuplicateResult({
        kind: failed ? 'error' : 'result',
        text: typeof msg.result === 'string' ? msg.result : failed ? JSON.stringify(msg.errors ?? 'Provider turn failed') : '',
      }, this.streamedText));
    } else if (type === 'system' && msg.subtype === 'init') {
      // Every round starts with init, including one the CLI starts by itself.
      this.sawResult = false;
      this.streamedText = false;
      noteClaudeModel(this.modelAlias, msg.model);
      emit(s, { kind: 'status', text: 'ready' });
    } else if (type === 'control_cancel_request') {
      // Claude withdrew a prompt (turn interrupted or answered elsewhere).
      const requestId = String(msg.request_id ?? '');
      if (s.pendingPermissions.delete(requestId)) {
        clearPermissionTimeout(s.info.agentSessionId, requestId);
        settleApproval(s, requestId, 'canceled');
      }
    } else if (type === 'control_request') {
      const requestId = String(msg.request_id ?? crypto.randomUUID());
      const request = (msg.request as Record<string, unknown> | undefined) ?? {};
      if (request.subtype !== 'can_use_tool') {
        // Hooks, MCP and other host callbacks are not offered by this client.
        this.writeControl({ type: 'control_response', response: { subtype: 'error', request_id: requestId, error: `Unsupported request: ${String(request.subtype ?? 'unknown')}` } });
        return;
      }
      const toolName = String(request.tool_name ?? 'tool');
      const toolInput = (request.input ?? {}) as Record<string, unknown>;
      const respond = (allow: boolean) => {
        // Claude's SDK control protocol: allow must echo the (possibly edited) input.
        const decision = allow
          ? { behavior: 'allow', updatedInput: toolInput }
          : { behavior: 'deny', message: 'The user denied this action from NexusLink.' };
        if (!this.writeControl({ type: 'control_response', response: { subtype: 'success', request_id: requestId, response: decision } })) {
          emit(s, { kind: 'error', text: 'failed to send permission response' });
        }
      };

      // Check selective safety against the session workspace folder
      const safety = isSafeAgentToolCall(toolName, toolInput, s.info.cwd);

      // Auto mode answers immediately, so a turn can never block on a phone that
      // is closed, backgrounded, or watching a different session. Actions that
      // would have required a tap are still announced, so the log stays honest.
      if (sessionApprovalMode(s) === 'auto') {
        respond(true);
        if (!safety.safe) {
          emit(s, { kind: 'status', text: `Auto-approved: ${safety.reason || toolName}` });
        }
        return;
      }

      if (safety.safe) {
        respond(true);
        return;
      }

      // A sub-agent's request names it in `agent_id` (only when announced).
      const agentId = this.agents.knownAgent(request.agent_id);
      emit(s, {
        kind: 'permission-request',
        refId: requestId,
        toolName,
        toolInput: JSON.stringify(toolInput, null, 2),
        text: safety.reason || `Allow ${toolName}?`,
        ...(agentId ? { agentId } : {}),
      });
      s.pendingPermissions.set(requestId, respond);
      trackPermissionTimeout(s, requestId);
    }
  }

  private writeControl(message: unknown): boolean {
    try {
      const stdin = this.proc?.stdin as unknown as { write(s: string): unknown; flush?: () => void } | undefined;
      if (!stdin) return false;
      stdin.write(JSON.stringify(message) + '\n');
      stdin.flush?.();
      return true;
    } catch {
      return false;
    }
  }

  prompt(text: string, opts?: AdapterPromptOpts): void {
    this.sawResult = false;
    this.streamedText = false;
    const nextKey = claudeSpawnKey(opts);
    // A new model / mode / effort needs a new process, and killing it would
    // stop background sub-agents. While any run, keep the process and say so.
    const keep = this.procAlive() && this.spawnKey !== nextKey && this.agents.runningCount > 0;
    if (!keep && this.hasPrompted && !this.resumeId && (!this.proc || this.proc.exitCode !== null || this.proc.killed || this.spawnKey !== nextKey)) {
      setBusy(this.session, false);
      emit(this.session, { kind: 'error', text: 'Cannot continue this conversation: provider session ID was not recovered.' });
      return;
    }
    if (keep) {
      emit(this.session, {
        kind: 'status',
        text: 'Sub-agents are still running, so this message keeps the current model, mode and effort. The new choice applies once they finish.',
      });
    }
    const proc = keep ? this.proc! : this.ensureProc(opts);
    this.hasPrompted = true;
    const line = JSON.stringify({
      type: 'user',
      message: { role: 'user', content: claudeUserContent(text, opts?.images) },
    });
    try {
      const stdin = proc.stdin as unknown as { write(s: string): unknown; flush?: () => void };
      stdin.write(line + '\n');
      stdin.flush?.();
    } catch {
      setBusy(this.session, false);
      emit(this.session, { kind: 'error', text: 'failed to reach the Claude process' });
    }
  }

  cancel(): void {
    // Claude Code has no in-band cancel on stream-json stdin; drop the process
    // and with it every sub-agent (foreground and background).
    this.endAgents('Stopped.');
    try {
      this.proc?.kill();
    } catch {
      // already gone
    }
    this.proc = null;
  }

  close(): void {
    // The session is being deleted: no closing events for it.
    this.agents.reset();
    this.session.info.runningAgents = 0;
    this.cancel();
  }
}

// ---------------------------------------------------------------------------
// Cursor CLI adapter — one `cursor-agent --print` process per prompt, chained
// with --resume for multi-turn conversations.
// ---------------------------------------------------------------------------

class CursorAdapter implements AgentAdapter {
  private proc: Proc | null = null;
  private streamGen = 0;
  private chatId: string | null = null;
  private sawResult = false;
  private pendingResult: AgentDelta | undefined;
  private streamedText = false;
  private lastText = '';
  private apiKey = process.env.CURSOR_API_KEY || '';
  private loggingIn = false;
  private autoLoginAttempted = false;
  private loginTimer: ReturnType<typeof setTimeout> | null = null;
  private idle = new TurnIdle(() => this.finishIdle());

  constructor(private session: AgentSession) {}

  bindHostChat(id: string): void {
    if (id.startsWith('ide:')) return;
    this.chatId = id;
  }

  private extraEnv(): Record<string, string> {
    const env: Record<string, string> = {};
    if (this.apiKey) env.CURSOR_API_KEY = this.apiKey;
    return env;
  }

  prompt(text: string, opts?: AdapterPromptOpts): void {
    const key = parseEnvApiKey(text, ['CURSOR_API_KEY']);
    if (key) {
      this.apiKey = key.value;
      this.cancel();
      setBusy(this.session, false);
      emit(this.session, {
        kind: 'status',
        text: 'Saved CURSOR_API_KEY for this chat. Send your task again.',
      });
      return;
    }
    if (looksLikeAgentLogin(text)) {
      this.startLogin();
      return;
    }
    this.runPrompt(text, opts);
  }

  private runPrompt(text: string, opts?: AdapterPromptOpts): void {
    this.cancel();
    this.sawResult = false;
    this.pendingResult = undefined;
    this.streamedText = false;
    this.lastText = '';
    this.idle.clear();
    const bin = resolveBin('cursor-agent') ?? 'cursor-agent';
    const argv = buildCursorArgv({
      permissionMode: opts?.permissionMode,
      bin,
      cwd: this.session.info.cwd,
      chatId: this.chatId,
      text,
      model: opts?.model,
      mode: opts?.mode,
      thinking: opts?.thinking,
      imagePaths: opts?.imagePaths,
      catalog: listAgentModels('cursor'),
    });
    const gen = this.streamGen;
    const { proc, stderr, drained } = spawnJsonCli(
      argv,
      this.session.info.cwd,
      (msg) => {
        if (this.streamGen !== gen) return;
        this.onEvent(msg);
      },
      this.extraEnv(),
    );
    this.proc = proc;
    proc.exited.then(async (code) => {
      if (this.streamGen !== gen) return;
      await drained.catch(() => {});
      if (this.streamGen !== gen) return;
      const errText = await stderr.catch(() => '');
      if (!this.session.info.busy) return;
      setBusy(this.session, false);
      const isSuccess = code === 0;
      const fail = finishCliTurn({
        sawResult: isSuccess,
        exitCode: code,
        stderr: isSuccess ? '' : errText,
      });
      if (!fail) {
        emit(this.session, this.pendingResult ?? { kind: 'result', text: '' });
        return;
      }
      if (isCliAuthError(fail.text ?? '')) {
        emit(this.session, {
          kind: 'error',
          text: rewriteCliAuthError(fail.text ?? '', 'Cursor CLI'),
        });
        if (!this.autoLoginAttempted) {
          this.autoLoginAttempted = true;
          this.startLogin();
        }
        return;
      }
      emit(this.session, fail);
    }).catch(() => {});
  }

  private startLogin(): void {
    if (this.loggingIn && this.proc && this.proc.exitCode === null) {
      setBusy(this.session, false);
      emit(this.session, {
        kind: 'status',
        text: 'Sign-in is already waiting — open the link above, or paste `CURSOR_API_KEY=…`.',
      });
      return;
    }
    this.cancel();
    this.loggingIn = true;
    setBusy(this.session, true);
    const bin = resolveBin('cursor-agent') ?? 'cursor-agent';
    const proc = Bun.spawn(spawnArgv([bin, 'login']), {
      cwd: this.session.info.cwd,
      stdin: 'ignore',
      stdout: 'pipe',
      stderr: 'pipe',
      env: hostEnv({
        NO_OPEN_BROWSER: '1',
        DISPLAY: process.env.DISPLAY || ':0',
        ...this.extraEnv(),
      }),
    } as unknown as SpawnOpts);
    this.proc = proc;
    emit(this.session, { kind: 'status', text: 'Starting Cursor sign-in on the PC…' });

    const gen = this.streamGen;
    let combined = '';
    let urlEmitted = false;
    const onChunk = (chunk: string) => {
      if (this.streamGen !== gen) return;
      combined += chunk;
      if (urlEmitted) return;
      const url = extractAuthUrl(combined);
      if (!url) return;
      urlEmitted = true;
      openUrlOnHost(url);
      setBusy(this.session, false);
      emit(this.session, {
        kind: 'text',
        text: [
          'Open this link to sign in (a browser may also open on the PC):',
          '',
          url,
          '',
          'Or paste a key from https://cursor.com/dashboard/api as `CURSOR_API_KEY=…`.',
        ].join('\n'),
      });
    };

    this.loginTimer = setTimeout(() => {
      try { proc.kill(); } catch { /* already gone */ }
    }, 5 * 60 * 1000);

    void Promise.all([
      pumpTextStream(proc.stdout, onChunk),
      pumpTextStream(proc.stderr, onChunk),
      proc.exited,
    ]).then(([, , code]) => {
      if (this.streamGen !== gen) return;
      this.loggingIn = false;
      if (this.loginTimer) {
        clearTimeout(this.loginTimer);
        this.loginTimer = null;
      }
      setBusy(this.session, false);
      if (code === 0) {
        this.autoLoginAttempted = false;
        emit(this.session, {
          kind: 'result',
          text: 'Signed in to Cursor CLI. Send your task again.',
        });
      } else if (!urlEmitted) {
        emit(this.session, {
          kind: 'error',
          text: rewriteCliAuthError(combined || 'login failed', 'Cursor CLI'),
        });
      }
    }).catch(() => {
      if (this.streamGen !== gen) return;
      this.loggingIn = false;
      setBusy(this.session, false);
    });
  }

  private onEvent(msg: Record<string, unknown>): void {
    const sid = sessionIdFromEvent(msg);
    if (sid) {
      this.chatId = sid;
      if (!this.session.info.hostChatId) {
        this.session.info.hostChatId = sid;
        saveAgentSessionsToDisk();
        broadcast({ type: 'agent-session-update', session: { ...this.session.info } });
      }
    }
    const events = parseCursorStreamEvent(msg);
    for (const ev of events) {
      if (ev.kind === 'text' || ev.kind === 'text-delta') {
        if ((ev.text ?? '') === this.lastText) continue;
        this.lastText = ev.text ?? '';
        this.streamedText = true;
      }
      if (
        !this.session.info.busy
        && (ev.kind === 'tool-start' || ev.kind === 'text' || ev.kind === 'text-delta')
      ) {
        this.sawResult = false;
    this.pendingResult = undefined;
        setBusy(this.session, true);
      }
      if (ev.kind === 'result') {
        this.pendingResult = withoutDuplicateResult(ev, this.streamedText);
        this.sawResult = true;
        continue;
      }
      if (ev.kind === 'error') {
        this.sawResult = true;
        setBusy(this.session, false);
      }
      emit(this.session, withoutDuplicateResult(ev, this.streamedText));
      this.idle.note(ev);
    }
  }

  private finishIdle(): void {
    // Output silence is not evidence of completion; wait for the process exit.
  }

  cancel(): void {
    this.streamGen += 1;
    this.idle.clear();
    if (this.loginTimer) {
      clearTimeout(this.loginTimer);
      this.loginTimer = null;
    }
    this.loggingIn = false;
    try {
      this.proc?.kill();
    } catch {
      // already gone
    }
    this.proc = null;
  }

  close(): void {
    this.cancel();
  }
}

// ---------------------------------------------------------------------------
// OpenCode adapter; also drives `qwen-box`, the same CLI in a container. v2 goes
// through workspace/opencode-turn.ts. Older versions run `opencode run --format json`
// per prompt, resumed with --session: JSONL step_start / text / tool_use / step_finish.
// ---------------------------------------------------------------------------

/** OpenCode before v2, which has no interface to talk to: one `run` per message. */
class OpenCodeRunAdapter implements AgentAdapter {
  private proc: Proc | null = null;
  private streamGen = 0;
  private ocSession: string | null = null;
  private sawResult = false;
  private pendingResult: AgentDelta | undefined;
  private streamedText = false;

  constructor(private session: AgentSession, private cli: 'opencode' | 'qwen-box' = 'opencode') {}

  get chatId(): string | null { return this.ocSession; }

  bindHostChat(id: string): void {
    this.ocSession = id;
  }

  prompt(text: string, opts?: AdapterPromptOpts): void {
    this.cancel();
    this.sawResult = false;
    this.pendingResult = undefined;
    this.streamedText = false;
    if (this.cli === 'qwen-box' && opts?.imagePaths?.length) {
      setBusy(this.session, false);
      emit(this.session, {
        kind: 'error',
        text: 'Qwen Docker cannot open photos from the phone: its container only sees the project folder. Send the message without the photo, or put the picture in the project folder.',
      });
      return;
    }
    const bin = resolveBin(this.cli) ?? this.cli;
    const argv = buildOpencodeArgv({
      permissionMode: opts?.permissionMode,
      bin,
      session: this.ocSession,
      text,
      model: opts?.model,
      mode: opts?.mode,
      thinking: opts?.thinking,
      variants: opencodeVariants.get(opts?.model ?? ''),
      imagePaths: opts?.imagePaths,
    });
    const gen = this.streamGen;
    const { proc, stderr, drained } = spawnJsonCli(
      argv,
      this.session.info.cwd,
      (msg) => {
        if (this.streamGen !== gen) return;
        this.onEvent(msg);
      },
    );
    this.proc = proc;
    proc.exited.then(async (code) => {
      if (this.streamGen !== gen) return;
      await drained.catch(() => {});
      if (this.streamGen !== gen) return;
      const errText = await stderr.catch(() => '');
      if (!this.session.info.busy) return;
      setBusy(this.session, false);
      const isSuccess = code === 0;
      const fail = finishCliTurn({
        sawResult: isSuccess,
        exitCode: code,
        stderr: isSuccess ? '' : errText,
      });
      if (!fail) {
        emit(this.session, this.pendingResult ?? { kind: 'result', text: '' });
        return;
      }
      emit(this.session, fail);
    }).catch(() => {});
  }

  private onEvent(msg: Record<string, unknown>): void {
    const sid = sessionIdFromEvent(msg);
    if (sid) {
      this.ocSession = sid;
      if (!this.session.info.hostChatId) {
        this.session.info.hostChatId = sid;
        saveAgentSessionsToDisk();
        broadcast({ type: 'agent-session-update', session: { ...this.session.info } });
      }
    }
    const events = parseOpencodeStreamEvent(msg);
    for (const ev of events) {
      if (ev.kind === 'text' || ev.kind === 'text-delta') {
        this.streamedText = true;
      }
      if (ev.kind === 'result') {
        this.pendingResult = withoutDuplicateResult(ev, this.streamedText);
        this.sawResult = true;
        continue;
      }
      if (ev.kind === 'error') {
        this.sawResult = true;
        setBusy(this.session, false);
      }
      emit(this.session, withoutDuplicateResult(ev, this.streamedText));
    }
  }

  cancel(): void {
    this.streamGen += 1;
    try {
      this.proc?.kill();
    } catch {
      // already gone
    }
    this.proc = null;
  }

  close(): void {
    this.cancel();
  }
}

/** Whether this CLI has the v2 interface; asked once per program and version. */
const opencodeV2 = new Map<string, boolean>();
async function speaksOpencodeV2(bin: string, cwd: string): Promise<boolean> {
  let key = bin;
  try { key += statSync(bin).mtimeMs; } catch { /* found through PATH only */ }
  const known = opencodeV2.get(key);
  if (known !== undefined) return known;
  const proc = Bun.spawn(spawnArgv([bin, '--version']), { cwd, env: hostEnv(), stdin: 'ignore', stdout: 'pipe', stderr: 'ignore', timeout: 60_000 });
  const [text, code] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
  const version = /(\d+)\.\d+\.\d+/.exec(text);
  // No version means the program did not start; its own error comes from the turn itself.
  if (code !== 0 || !version) return false;
  const v2 = Number(version[1]) >= 2;
  opencodeV2.set(key, v2);
  return v2;
}

/**
 * OpenCode and Qwen Docker. v2 is driven through its own interface, so the
 * agent's questions reach the phone and the answers reach the agent.
 */
class OpenCodeAdapter implements AgentAdapter {
  private turn: OpencodeTurn | undefined;
  private stopping: Promise<void> | undefined;
  private legacy: OpenCodeRunAdapter | undefined;
  private chat: string | null = null;
  private generation = 0;
  private endProgress: (() => void) | undefined;

  constructor(private session: AgentSession, private cli: 'opencode' | 'qwen-box' = 'opencode') {}

  bindHostChat(id: string): void { this.chat = id; }

  prompt(text: string, opts?: AdapterPromptOpts): void {
    this.cancel();
    const session = this.session;
    if (this.cli === 'qwen-box' && opts?.imagePaths?.length) {
      setBusy(session, false);
      emit(session, {
        kind: 'error',
        text: 'Qwen Docker cannot open photos from the phone: its container only sees the project folder. Send the message without the photo, or put the picture in the project folder.',
      });
      return;
    }
    const generation = this.generation;
    const bin = resolveBin(this.cli) ?? this.cli;
    void (async () => {
      const v2 = await speaksOpencodeV2(bin, session.info.cwd).catch(() => false);
      await this.stopping?.catch(() => {});
      if (generation !== this.generation) return;
      if (!v2) {
        this.legacy ??= new OpenCodeRunAdapter(session, this.cli);
        const known = this.legacy.chatId ?? this.chat ?? session.info.hostChatId;
        if (known) this.legacy.bindHostChat(known);
        this.legacy.prompt(text, opts);
        return;
      }
      await this.startTurn(generation, bin, text, opts);
    })();
  }

  private async startTurn(generation: number, bin: string, text: string, opts?: AdapterPromptOpts): Promise<void> {
    const session = this.session;
    const id = session.info.agentSessionId;
    const current = () => generation === this.generation;
    const model = opts?.model && opts.model !== 'default' ? opts.model : undefined;
    session.localModel = model ? opencodeLocal.get(model) : undefined;
    const progress = this.showProgress();
    const turn = new OpencodeTurn(
      opencodeCliClient((args) => spawnArgv([bin, ...args]), session.info.cwd, hostEnv()),
      {
        text,
        session: this.chat ?? session.info.hostChatId,
        directory: this.cli === 'qwen-box' ? qwenBoxFolder(session.info.cwd) : session.info.cwd,
        model,
        variant: model ? opencodeVariant(opts?.thinking, opencodeVariants.get(model)) : undefined,
        plan: opts?.mode === 'plan',
        imagePaths: opts?.imagePaths,
        // Ask turns reach this adapter only after whole-turn approval in Nexus.
        autoApprove: !!opts?.permissionMode,
      },
      {
        session: (chat) => {
          if (!current()) return;
          this.chat = chat;
          if (session.info.hostChatId === chat) return;
          session.info.hostChatId = chat;
          saveAgentSessionsToDisk();
          broadcast({ type: 'agent-session-update', session: { ...session.info } });
        },
        emit: (event) => { if (current()) emit(session, event); },
        observe: (event) => { if (current() && progress.feed(event)) silentTouch(session); },
        ask: (requestId, questions) => {
          if (!current()) return;
          progress.waitForUser();
          // Same path as an approval, so it also notifies and shows under "Needs you".
          emit(session, {
            kind: 'permission-request', refId: requestId, toolName: QUESTION_TOOL,
            toolInput: JSON.stringify({ questions }),
            text: questions.map((q) => q.question).join('\n'),
          });
        },
        settled: (requestId, outcome) => {
          if (current() && pendingApprovalEvents.get(id)?.has(requestId)) settleQuestion(session, requestId, outcome === 'answered' ? 'allowed' : 'canceled', outcome === 'answered' ? 'Answered on the PC.' : 'The question was withdrawn.');
        },
        resumed: () => {
          if (!current()) return;
          session.info.taskState = 'running';
          this.showProgress(progress);
          setBusy(session, true);
        },
        end: (error) => {
          if (!current()) return;
          this.endProgress?.();
          for (const event of pendingAgentApprovals(id)) settleQuestion(session, event.refId!, 'canceled', 'The question was withdrawn.');
          setBusy(session, false);
          emit(session, error === undefined ? { kind: 'result', text: '' } : { kind: 'error', text: error });
        },
      },
    );
    this.turn = turn;
    await turn.start();
  }

  /** Send the running step to the phone once a second while it changes. */
  private showProgress(progress = new OpencodeProgress(Date.now())): OpencodeProgress {
    this.endProgress?.();
    const session = this.session;
    const agentSessionId = session.info.agentSessionId;
    session.progress = progress;
    let sent = '', sentAt = 0;
    const timer = setInterval(() => {
      progress.queuedBehind = chatAheadInLine(session, progress);
      const live = progress.current();
      const text = JSON.stringify(live);
      // Repeated now and then, for a phone that has just reconnected.
      if (text === sent && Date.now() - sentAt < 5000) return;
      sent = text;
      sentAt = Date.now();
      broadcast({ type: 'agent-live', agentSessionId, live });
    }, 1000);
    timer.unref?.();
    this.endProgress = () => {
      this.endProgress = undefined;
      clearInterval(timer);
      if (session.progress === progress) delete session.progress;
      broadcast({ type: 'agent-live', agentSessionId, live: null });
    };
    return progress;
  }

  async answer(requestId: string, answers: unknown): Promise<string | undefined> {
    return this.turn ? this.turn.answer(requestId, answers) : 'This question is already closed.';
  }

  /** A question has no yes: refusing it means going on without an answer. */
  permission(requestId: string, allow: boolean): void {
    if (!allow) this.turn?.skip(requestId);
  }

  cancel(): void {
    this.generation += 1;
    this.endProgress?.();
    this.legacy?.cancel();
    if (this.turn) this.stopping = this.turn.stop();
    this.turn = undefined;
  }

  close(): void { this.cancel(); }
}

/** The title of the chat a local model is working on while this one still waits for its first word. */
function chatAheadInLine(session: AgentSession, progress: OpencodeProgress): string | undefined {
  if (!session.localModel || !progress.unanswered || Date.now() - progress.waitingSince < 3000) return undefined;
  let ahead: AgentSession | undefined;
  for (const other of agentSessions.values()) {
    const theirs = other.progress;
    if (other === session || !other.info.busy || other.localModel !== session.localModel || !theirs?.usesModel) continue;
    if (!theirs.unanswered) { ahead = other; break; }
    if (theirs.waitingSince < progress.waitingSince && theirs.waitingSince < (ahead?.progress?.waitingSince ?? Infinity)) ahead = other;
  }
  return ahead && clipTitle(ahead.info.title).slice(0, 60);
}

/** Where a Qwen Docker container sees the project folder. */
function qwenBoxFolder(cwd: string): string {
  let folder = cwd;
  try { folder = realpathSync(cwd); } catch { /* the turn itself will say it is gone */ }
  return `/work/${basename(folder).replace(/[^\p{L}\p{N}\-_.]/gu, '-')}`;
}

// ---------------------------------------------------------------------------
// Antigravity adapter — `agy -p` with stream-json, resumed via --conversation.
// ---------------------------------------------------------------------------

class AntigravityAdapter implements AgentAdapter {
  private proc: Proc | null = null;
  private streamGen = 0;
  private conversationId: string | null = null;
  private sawResult = false;
  private resultDelivered = false;
  private streamedText = false;
  private newProjectAttempted = false;
  private authUrlEmitted = false;
  private authHintEmitted = false;
  private loggingIn = false;
  private apiKey = process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY || '';

  constructor(private session: AgentSession) {}

  bindHostChat(id: string): void {
    this.conversationId = id;
  }

  private extraEnv(): Record<string, string> {
    const env: Record<string, string> = {};
    if (this.apiKey) {
      env.GEMINI_API_KEY = this.apiKey;
      env.GOOGLE_API_KEY = this.apiKey;
    }
    return env;
  }

  prompt(text: string, opts?: AdapterPromptOpts): void {
    const key = parseEnvApiKey(text, ['GEMINI_API_KEY', 'GOOGLE_API_KEY']);
    if (key) {
      this.apiKey = key.value;
      this.cancel();
      setBusy(this.session, false);
      emit(this.session, {
        kind: 'status',
        text: `Saved ${key.name} for this chat. Send your task again.`,
      });
      return;
    }
    if (looksLikeAgentLogin(text)) {
      this.startLogin();
      return;
    }
    this.cancel();
    this.sawResult = false;
    this.resultDelivered = false;
    this.streamedText = false;
    this.authUrlEmitted = false;
    this.authHintEmitted = false;
    const bin = resolveBin('agy') ?? resolveBin('antigravity') ?? 'agy';
    const cwd = this.session.info.cwd;
    const projectId = cwd ? agyProjectIdForCwd(cwd) : undefined;
    const newProject = !this.conversationId && !projectId && !this.newProjectAttempted;
    if (newProject) this.newProjectAttempted = true;
    const argv = buildAgyArgv({
      permissionMode: opts?.permissionMode,
      bin,
      cwd,
      conversationId: this.conversationId,
      projectId,
      newProject,
      text,
      model: opts?.model,
      mode: opts?.mode,
      thinking: opts?.thinking,
      imagePaths: opts?.imagePaths,
      catalog: listAgentModels('antigravity'),
    });
    let stderrCombined = '';
    const gen = this.streamGen;
    const { proc, stderr, drained } = spawnJsonCli(
      argv,
      this.session.info.cwd,
      (msg) => {
        if (this.streamGen !== gen) return;
        this.onEvent(msg);
      },
      this.extraEnv(),
      (chunk) => {
        if (this.streamGen !== gen) return;
        stderrCombined += chunk;
        this.onAuthNoise(stderrCombined);
      },
      { stdin: 'pipe' },
    );
    this.proc = proc;
    proc.exited.then(async (code) => {
      if (this.streamGen !== gen) return;
      // A grandchild that inherited the pipes must not keep the turn open.
      await settleWithin(drained, 2000, undefined);
      if (this.streamGen !== gen) return;
      const errText = await settleWithin(stderr, 1000, stderrCombined);
      if (this.conversationId) {
        let changed = false;
        if (!this.session.info.hostChatId) {
          this.session.info.hostChatId = this.conversationId;
          changed = true;
        }
        if (isDefaultSessionTitle(this.session.info.title, this.session.info.agent)) {
          const agyTitle = getAgyChatTitle(this.conversationId);
          if (agyTitle) {
            this.session.info.title = agyTitle;
            changed = true;
          }
        }
        if (changed) {
          saveAgentSessionsToDisk();
          broadcast({ type: 'agent-session-update', session: { ...this.session.info } });
        }
      }
      if (this.resultDelivered || !this.session.info.busy) return;
      setBusy(this.session, false);
      const isSuccess = (code === 0 && (this.sawResult || this.streamedText)) || (this.sawResult && code === 0);
      if (code === 0 && !isSuccess) {
        // Exited cleanly but never said anything: not a finished turn.
        emit(this.session, {
          kind: 'error',
          text: 'Antigravity ended unexpectedly: it exited without a reply. Send your message again.',
        });
        return;
      }
      const fail = finishCliTurn({
        sawResult: isSuccess,
        exitCode: code,
        stderr: isSuccess ? '' : errText,
      });
      if (!fail) {
        emit(this.session, { kind: 'result', text: '' });
        return;
      }
      emit(this.session, { kind: 'error', text: turnEndError(fail.text ?? '', 'Antigravity') });
    }).catch(() => {});
  }

  permission(requestId: string, allow: boolean): void {
    const cb = this.session.pendingPermissions.get(requestId);
    if (cb) {
      this.session.pendingPermissions.delete(requestId);
      cb(allow);
    }
  }

  private onEvent(msg: Record<string, unknown>): void {
    const sid = sessionIdFromEvent(msg);
    if (sid) {
      this.conversationId = sid;
      let changed = false;
      if (!this.session.info.hostChatId) {
        this.session.info.hostChatId = sid;
        changed = true;
      }
      if (isDefaultSessionTitle(this.session.info.title, this.session.info.agent)) {
        const agyTitle = getAgyChatTitle(sid);
        if (agyTitle) {
          this.session.info.title = agyTitle;
          changed = true;
        }
      }
      if (changed) {
        saveAgentSessionsToDisk();
        broadcast({ type: 'agent-session-update', session: { ...this.session.info } });
      }
    }
    const events = parseAgyStreamEvent(msg);
    for (const ev of events) {
      if (ev.kind === 'text' || ev.kind === 'text-delta') this.streamedText = true;
      if (ev.kind === 'result') {
        // Deliver now: the CLI may stay alive after its result, and the turn
        // is over. Errors never reach here as results (the parser turns an
        // ERROR status into an error event), so nothing needs the exit code.
        this.sawResult = true;
        this.resultDelivered = true;
        if (this.session.info.busy) {
          setBusy(this.session, false);
          emit(this.session, withoutDuplicateResult(ev, this.streamedText));
        }
        continue;
      }
      if (ev.kind === 'error') {
        this.sawResult = true;
        setBusy(this.session, false);
      }

      // Check tool safety & permissions
      if (ev.kind === 'permission-request') {
        const requestId = ev.refId || crypto.randomUUID();
        const respond = (allow: boolean) => {
          try {
            const stdin = this.proc?.stdin as unknown as { write(s: string): unknown; flush?: () => void } | undefined;
            stdin?.write(JSON.stringify({
              type: 'control_response',
              request_id: requestId,
              response: { allowed: allow },
            }) + '\n');
            stdin?.flush?.();
          } catch {
            emit(this.session, { kind: 'error', text: 'failed to send permission response to Antigravity' });
          }
        };

        const approvalMode = sessionApprovalMode(this.session);
        if (approvalMode === 'auto') {
          respond(true);
          emit(this.session, { kind: 'status', text: `Auto-approved: ${ev.toolName || 'action'}` });
          continue;
        }

        this.session.pendingPermissions.set(requestId, respond);
        trackPermissionTimeout(this.session, requestId);
        emit(this.session, ev);
        continue;
      }

      if (ev.kind === 'tool-start') {
        const safety = isSafeAgentToolCall(ev.toolName ?? 'tool', ev.toolInput, this.session.info.cwd);
        const approvalMode = sessionApprovalMode(this.session);
        if (approvalMode === 'auto') {
          if (!safety.safe) {
            emit(this.session, { kind: 'status', text: `Auto-approved: ${safety.reason || ev.toolName}` });
          }
        } else if (!safety.safe) {
          this.cancel();
          setBusy(this.session, false);
          emit(this.session, {
            kind: 'error',
            text: `Action blocked by safety policy: ${safety.reason || ev.toolName}. Turn cancelled to prevent unauthorized changes. Switch approval mode to auto in chat settings to allow this command.`,
          });
          return;
        }
      }

      const out = ev.kind === 'error'
        ? { kind: 'error' as const, text: turnEndError(ev.text ?? '', 'Antigravity') }
        : ev;
      emit(this.session, withoutDuplicateResult(out, this.streamedText));
    }
  }

  private onAuthNoise(combined: string): void {
    const url = extractAuthUrl(combined);
    if (url && !this.authUrlEmitted) {
      this.authUrlEmitted = true;
      this.authHintEmitted = true;
      openUrlOnHost(url);
      setBusy(this.session, false);
      emit(this.session, {
        kind: 'text',
        text: [
          'Open this link to sign in to Antigravity (a browser may also open on the PC):',
          '',
          url,
          '',
          'Then send your task again. Or paste `GEMINI_API_KEY=…`.',
        ].join('\n'),
      });
      return;
    }
    if (this.authHintEmitted) return;
    if (!/not logged into|not authenticated|interactive oauth|starting oauth/i.test(combined)) {
      return;
    }
    this.authHintEmitted = true;
    emit(this.session, {
      kind: 'status',
      text: 'Antigravity needs a Google sign-in on the PC. A browser may open — finish it there.',
    });
  }

  private startLogin(): void {
    if (this.loggingIn && this.proc && this.proc.exitCode === null) {
      setBusy(this.session, false);
      emit(this.session, {
        kind: 'status',
        text: 'Sign-in is already waiting — finish it in the PC browser, or paste `GEMINI_API_KEY=…`.',
      });
      return;
    }
    this.cancel();
    this.loggingIn = true;
    this.authUrlEmitted = false;
    this.authHintEmitted = false;
    setBusy(this.session, true);
    const bin = resolveBin('agy') ?? 'agy';
    const proc = Bun.spawn(
      spawnArgv([bin, '--output-format', 'text', '--print-timeout', '3m', '-p', 'ping']),
      {
        cwd: this.session.info.cwd,
        stdin: 'ignore',
        stdout: 'pipe',
        stderr: 'pipe',
        env: hostEnv({
          NO_OPEN_BROWSER: '1',
          DISPLAY: process.env.DISPLAY || ':0',
          ...this.extraEnv(),
        }),
      } as unknown as SpawnOpts,
    );
    this.proc = proc;
    emit(this.session, {
      kind: 'status',
      text: 'Starting Antigravity sign-in on the PC…',
    });
    const gen = this.streamGen;
    let combined = '';
    const onChunk = (chunk: string) => {
      if (this.streamGen !== gen) return;
      combined += chunk;
      this.onAuthNoise(combined);
    };
    void Promise.all([
      pumpTextStream(proc.stdout, onChunk),
      pumpTextStream(proc.stderr, onChunk),
      proc.exited,
    ]).then(([, , code]) => {
      if (this.streamGen !== gen) return;
      this.loggingIn = false;
      setBusy(this.session, false);
      if (this.authUrlEmitted) return;
      if (code === 0) {
        emit(this.session, {
          kind: 'result',
          text: 'Signed in to Antigravity. Send your task again.',
        });
        return;
      }
      emit(this.session, {
        kind: 'error',
        text: rewriteCliAuthError(combined || 'authentication failed or timed out', 'Antigravity'),
      });
    }).catch(() => {
      if (this.streamGen !== gen) return;
      this.loggingIn = false;
      setBusy(this.session, false);
    });
  }

  cancel(): void {
    this.streamGen += 1;
    this.loggingIn = false;
    try {
      this.proc?.kill();
    } catch {
      // already gone
    }
    this.proc = null;
  }

  close(): void {
    this.cancel();
  }
}

// ---------------------------------------------------------------------------
// Mock adapter — deterministic canned conversation for tests and demos, so the
// whole gateway → WS → phone chat pipeline can be exercised without any CLI.
// ---------------------------------------------------------------------------

class MockAdapter implements AgentAdapter {
  private timers: ReturnType<typeof setTimeout>[] = [];

  constructor(private session: AgentSession) {}

  prompt(text: string, opts?: AdapterPromptOpts): void {
    const s = this.session;
    const at = (ms: number, fn: () => void) => this.timers.push(setTimeout(fn, ms));
    const bits: string[] = [];
    if (opts?.mode && opts.mode !== 'agent') bits.push(`mode=${opts.mode}`);
    if (opts?.thinking) bits.push(`thinking=${opts.thinking}`);
    if (opts?.model) bits.push(`model=${opts.model}`);
    if (opts?.imagePaths?.length) bits.push(`${opts.imagePaths.length} photo(s)`);
    const extras = bits.length ? `\n\nComposer: ${bits.join(', ')}` : '';
    at(150, () => emit(s, { kind: 'thinking', text: 'Looking at the request…' }));
    at(400, () =>
      emit(s, {
        kind: 'tool-start',
        toolName: 'Shell',
        toolInput: JSON.stringify({ command: 'echo demo' }, null, 2),
        refId: 'mock-1',
      }));
    at(500, () => {
      const respond = (allow: boolean) => {
        if (!allow) {
          emit(s, { kind: 'error', text: 'Permission denied' });
          setBusy(s, false);
          emit(s, { kind: 'result', text: '' });
          return;
        }
        emit(s, { kind: 'tool-end', refId: 'mock-1', toolOutput: 'demo\n' });
        emit(s, {
          kind: 'text',
          text: `You said: "${text}"${extras}\n\nThis is the **demo agent** — install Claude Code, Cursor CLI, OpenCode, or Antigravity on the PC to chat with a real agent here.\n\n\`\`\`diff\n--- a/README.md\n+++ b/README.md\n@@ -1,3 +1,4 @@\n # NexusLink\n+Phone OS for your PC\n\`\`\``,
        });
        setBusy(s, false);
        emit(s, { kind: 'result', text: '' });
      };
      if (sessionApprovalMode(s) === 'auto') respond(true);
      else {
        s.pendingPermissions.set('mock-perm', respond);
        emit(s, {
          kind: 'permission-request',
          refId: 'mock-perm',
          toolName: 'Shell',
          toolInput: JSON.stringify({ command: 'echo demo' }, null, 2),
          text: 'Allow the demo agent to run `echo demo`?',
        });
        trackPermissionTimeout(s, 'mock-perm');
      }
    });
  }

  cancel(): void {
    this.timers.forEach(clearTimeout);
    this.timers = [];
  }

  close(): void {
    this.cancel();
  }
}

export function buildCodexArgv(opts: {
  bin: string;
  cwd: string;
  threadId?: string | null;
  text: string;
  model?: string;
  mode?: AgentMode;
  thinking?: string;
  imagePaths?: string[];
}): string[] {
  if (opts.mode === 'plan') throw new Error('Codex Plan mode is unavailable. Select Agent mode.');
  const argv = [opts.bin, 'exec', '--json', '--cd', opts.cwd];
  if (opts.model && opts.model !== 'default') argv.push('--model', opts.model);
  const effort = thinkingToEffort(opts.thinking);
  if (effort && isModelEffortSupported('codex', opts.model)) argv.push('--config', `model_reasoning_effort=${JSON.stringify(effort)}`);
  if (opts.threadId) argv.push('resume', opts.threadId);
  for (const p of opts.imagePaths ?? []) argv.push('--image', p);
  argv.push(opts.text.trim() || 'Please proceed.');
  return argv;
}

export function parseCodexStreamEvent(msg: Record<string, unknown>): AgentDelta[] {
  const type = String(msg.type ?? msg.event ?? '');
  if (type === 'item.created' || type === 'item.updated' || type === 'item.completed') {
    const item = (msg.item ?? msg.data ?? {}) as Record<string, unknown>;
    const itemType = String(item.type ?? '');
    if (itemType === 'message' || itemType === 'agent_message') {
      const text = typeof item.text === 'string' ? item.text : typeof item.content === 'string' ? item.content : '';
      if (text) return [{ kind: 'text', text }];
      return [];
    }
    if (itemType === 'reasoning' || itemType === 'thinking') {
      const text = typeof item.text === 'string' ? item.text : '';
      if (text) return [{ kind: 'thinking', text }];
      return [];
    }
    if (itemType === 'command_execution' || itemType === 'function_call' || itemType === 'tool_call') {
      const name = String(item.command ?? item.name ?? item.tool ?? 'tool');
      const refId = String(item.id ?? item.call_id ?? '');
      const input = typeof item.arguments === 'string' ? item.arguments : JSON.stringify(item.input ?? item.arguments ?? {}, null, 2);
      return [{ kind: 'tool-start', toolName: name, toolInput: input, refId }];
    }
    if (itemType === 'command_output' || itemType === 'function_call_output' || itemType === 'tool_output') {
      const refId = String(item.call_id ?? item.id ?? '');
      const output = String(item.output ?? item.content ?? '').slice(0, 4000);
      return [{ kind: 'tool-end', toolName: 'tool', toolOutput: output, refId }];
    }
  }
  if (type === 'turn.completed' || type === 'response.completed') return [{ kind: 'result', text: '' }];
  if (type === 'error' || type === 'turn.failed') {
    return [{ kind: 'error', text: sanitizeCliError(String(msg.message ?? msg.error ?? 'Codex error'), 'Codex') }];
  }
  if (type === 'text' || type === 'content_block_delta') {
    const text = typeof msg.text === 'string' ? msg.text : typeof (msg.delta as any)?.text === 'string' ? (msg.delta as any).text : '';
    if (text) return [{ kind: 'text-delta', text }];
  }
  return [];
}

/** An app-server kept for a continued Codex chat is closed after this much idle time. */
const CODEX_IDLE_CLOSE_MS = 10 * 60 * 1000;
class CodexAppServerAdapter implements AgentAdapter {
  private server?: CodexAppServer;
  private initialization?: Promise<void>;
  private threadId?: string;
  private turnId?: string;
  private generation=0;
  private streamed = new Set<string>();
  /** Collaboration mode sticks to the thread, so an Agent turn after a Plan turn must reset it. */
  private planActive=false;
  private idleTimer?: ReturnType<typeof setTimeout>;
  constructor(private session: AgentSession) {}
  bindHostChat(id:string) {this.threadId=id;}
  /** Each continued chat holds a codex app-server; release it when the chat goes quiet. */
  private scheduleIdleClose() {
    clearTimeout(this.idleTimer);
    this.idleTimer=setTimeout(()=>{
      if(this.session.info.busy || this.session.pendingPermissions.size)return this.scheduleIdleClose();
      this.server?.close();this.server=undefined;this.initialization=undefined;
    },CODEX_IDLE_CLOSE_MS);
    (this.idleTimer as {unref?:()=>void}).unref?.();
  }
  private async ready() {
    if(!this.initialization) {
      const server=new CodexAppServer({
        notification:(method,params)=>this.notification(method,params),
        request:(id,method,params)=>this.request(id,method,params),
        closed:()=>{
          if(this.server!==server)return;
          this.initialization=undefined;this.server=undefined;
          if(this.session.info.busy){emit(this.session,{kind:'error',text:'Codex disconnected. Check the PC installation and sign-in before replying.'});setBusy(this.session,false);}
        },
      });
      this.server=server;
      this.initialization=server.initialize(resolveBin('codex') || 'codex').catch(error=>{server.close();if(this.server===server){this.server=undefined;this.initialization=undefined;}throw error;});
    }
    await this.initialization;
  }
  prompt(text:string,options:AdapterPromptOpts={}) {
    const generation=++this.generation;
    clearTimeout(this.idleTimer);
    this.streamed.clear();
    void this.start(text,options,generation).catch(()=>{
      if(generation!==this.generation)return;
      emit(this.session,{kind:'error',text:'Codex could not start this reply. Update Codex and check its sign-in on the PC.'});setBusy(this.session,false);
    });
  }
  private async start(text:string,options:AdapterPromptOpts,generation:number) {
    await this.ready();
    if(generation!==this.generation)return;
    const result=await this.server!.request(this.threadId?'thread/resume':'thread/start',this.threadId?{threadId:this.threadId}:{cwd:this.session.info.cwd,...(options.model?{model:options.model}:{})});
    if(generation!==this.generation)return;
    if(!result.thread?.id)throw new Error('Codex returned no thread identity');
    this.threadId=result.thread.id;
    this.session.info.hostChatId=this.threadId;
    saveAgentSessionsToDisk();broadcast({type:'agent-session-update',session:{...this.session.info}});
    const input:any[]=[{type:'text',text}];
    for(const path of options.imagePaths || []) input.push({type:'localImage',path});
    const effort=options.thinking?(options.thinking==='extra-high'?'xhigh':options.thinking):undefined;
    const plan=options.mode==='plan';
    const model=options.model || result.model;
    if(plan && !model)throw new Error('Codex returned no model for Plan mode');
    const collaborationMode=plan || this.planActive?{collaborationMode:{mode:plan?'plan':'default',settings:{model,reasoning_effort:effort ?? null,developer_instructions:null}}}:{};
    const turn=await this.server!.request('turn/start',{threadId:this.threadId,input,...codexPermissionPolicy(this.session.info.permissionMode,this.session.info.cwd),...(options.model?{model:options.model}:{}),...(effort?{effort}:{}),...collaborationMode});
    this.planActive=plan;
    if(generation!==this.generation){if(turn.turn?.id)await this.server?.request('turn/interrupt',{threadId:this.threadId,turnId:turn.turn.id});return;}
    if(this.session.info.busy)this.turnId=turn.turn?.id;
  }
  private notification(method:string,params:any) {
    if(params?.threadId && params.threadId!==this.threadId)return;
    // Late items after turn/completed (or a turn started by another client on this
    // thread) are still part of the conversation; keep them instead of dropping.
    if(method==='item/agentMessage/delta' || method==='item/plan/delta') {
      this.streamed.add(params.itemId);emit(this.session,{kind:'text-delta',text:params.delta,refId:params.itemId});
    } else if(method==='item/started' || method==='item/completed') {
      const item=params.item;
      if((item?.type==='agentMessage' || item?.type==='plan') && method==='item/completed' && !this.streamed.has(item.id))emit(this.session,{kind:'text',text:item.text,refId:item.id});
      else if(item?.type==='commandExecution' || item?.type==='fileChange')emit(this.session,{kind:method==='item/started'?'tool-start':'tool-end',toolName:item.type==='commandExecution'?'Command':'File changes',toolInput:item.command || JSON.stringify(item.changes),toolOutput:item.aggregatedOutput,refId:item.id});
    } else if(method==='turn/started') {this.turnId=params.turn?.id;}
    else if(method==='turn/completed') {
      const failed=params.turn?.status==='failed';
      emit(this.session,{kind:failed?'error':'result',text:failed?'Codex reply failed. Check the app on the PC.':''});
      if(this.session.info.busy)setBusy(this.session,false);
      this.turnId=undefined;this.scheduleIdleClose();
    } else if(method==='error' && params.willRetry!==true) {
      emit(this.session,{kind:'error',text:'Codex reported an error. Check sign-in and configuration on the PC.'});
      if(this.session.info.busy)setBusy(this.session,false);
      this.scheduleIdleClose();
    }
  }
  private request(id:string|number,method:string,params:any) {
    const ref=String(id);
    if(params?.threadId!==this.threadId || !this.session.info.busy) {this.server?.respond(id,{decision:'decline'});return;}
    if(!['item/commandExecution/requestApproval','item/fileChange/requestApproval'].includes(method)) {
      if(method==='item/permissions/requestApproval')this.server?.respond(id,{permissions:{},scope:'turn'});
      // Unanswered questions let a Plan turn carry on with its own assumptions.
      else if(method==='item/tool/requestUserInput')this.server?.respond(id,{answers:{}});
      else this.server?.reject(id);
      emit(this.session,{kind:'status',text:'Codex requested an interaction this phone does not support. Open the chat on the PC.'});return;
    }
    if(sessionApprovalMode(this.session)==='auto'){this.server?.respond(id,{decision:'accept'});return;}
    const server=this.server;
    this.session.pendingPermissions.set(ref,allow=>server?.respond(id,{decision:allow?'accept':'decline'}));
    emit(this.session,{kind:'permission-request',refId:ref,toolName:method==='item/commandExecution/requestApproval'?'Command':'File changes',toolInput:JSON.stringify(params),text:params.reason || 'Codex needs your approval.'});
    // Unanswered approvals are declined after the standard timeout instead of wedging the turn.
    trackPermissionTimeout(this.session,ref);
  }
  permission(id:string,allow:boolean) {const callback=this.session.pendingPermissions.get(id);this.session.pendingPermissions.delete(id);callback?.(allow);}
  cancel() {
    ++this.generation;
    if(this.server && this.threadId && this.turnId)void this.server.request('turn/interrupt',{threadId:this.threadId,turnId:this.turnId}).catch(()=>{});
  }
  close() {clearTimeout(this.idleTimer);this.cancel();this.server?.close();this.server=undefined;this.initialization=undefined;}
}

export function archiveAgentSession(id:string,archived:boolean) {
  const s=agentSessions.get(id);if(!s)throw new Error('Task not found');
  s.info.archived=archived;
  void persistAgent({info:s.info,events:[]}).then(()=>broadcast({type:'agent-session-update',session:{...s.info}}));
  return {...s.info};
}

import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

export type BgMode = 'quality' | 'eco';

export const BG_WRITER_MODELS: Record<BgMode, string> = {
  quality: 'bg-mem-quality',
  eco: 'bg-mem-eco',
};
export const ECO_HYDROGEN_FALLBACK_MODEL = 'bg-audit-primary';
const ECO_HYDROGEN_WINDOW_MS = 10 * 60 * 1_000;
const ECO_HYDROGEN_CAP_10M = 12;
const ECO_HYDROGEN_FG_CONCURRENCY_LIMIT = 8;
const DEFAULT_CONCURRENCY_URL = 'http://127.0.0.1:18417/v1/magpie/concurrency';
const DEFAULT_CONCURRENCY_TIMEOUT_MS = 2_500;
const FOREGROUND_GOOGLE_MODEL_RE = /(?:^google\/|gemini-4-(?:argon|carbon|hydrogen)|gemini-pro|gemini-flash)/i;
const BACKGROUND_AGENT_NAMES = new Set([
  'session-audit',
  'claude-mem',
  'mem-observer',
  'bg-audit-primary',
  'bg-audit-shadow',
  'bg-mem-eco',
  'bg-mem-quality',
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

export type BgWriterTask = 'claude-mem/observation' | 'claude-mem/summary' | 'claude-mem/field-compression' | 'claude-mem/wrapup';

interface GptWriter {
  model: string;
  reasoningEffort?: string;
}

export function parseBgWriterState(raw: string, taskName: BgWriterTask = 'claude-mem/observation'): {
  mode: BgMode;
  gptWriter?: GptWriter;
} {
  try {
    const state: unknown = JSON.parse(raw);
    if (!isRecord(state)) return { mode: 'quality' };
    const mode = state.mode === 'eco' ? 'eco' : 'quality';
    const task = isRecord(state.qualified_tasks) ? state.qualified_tasks[taskName] : undefined;
    if (state.profile !== 'gpt' || !isRecord(task) || !isNonEmptyString(task.model)) return { mode };

    // quota_target is for UI quota alerts only; omit X-Magpie-Account so Magpie routes across the whole provider pool.
    return {
      mode,
      gptWriter: {
        model: task.model,
        ...(isNonEmptyString(task.effort) ? { reasoningEffort: task.effort } : {}),
      },
    };
  } catch {
    return { mode: 'quality' };
  }
}

export function readBgWriterState(taskName: BgWriterTask = 'claude-mem/observation'): ReturnType<typeof parseBgWriterState> {
  const filePath = process.env.CLAUDE_MEM_BG_MODE_FILE || join(homedir(), '.magpie-machine/home/.config/magpie/bg-mode.json');
  try {
    return parseBgWriterState(readFileSync(filePath, 'utf-8'), taskName);
  } catch {
    return { mode: 'quality' };
  }
}

export async function reserveEcoHydrogenTail(sendTimestamps: number[], signal: AbortSignal): Promise<boolean> {
  if (!hasEcoTailCapacity(sendTimestamps)) return false;
  if (!(await canUseEcoHydrogenTail(signal))) return false;
  signal.throwIfAborted();
  if (!hasEcoTailCapacity(sendTimestamps)) return false;
  sendTimestamps.push(Date.now());
  return true;
}

function hasEcoTailCapacity(sendTimestamps: number[]): boolean {
  const now = Date.now();
  while (sendTimestamps.length > 0 && sendTimestamps[0]! < now - ECO_HYDROGEN_WINDOW_MS) {
    sendTimestamps.shift();
  }
  return sendTimestamps.length < ECO_HYDROGEN_CAP_10M;
}

async function canUseEcoHydrogenTail(signal: AbortSignal): Promise<boolean> {
  const concurrencyUrl = (process.env.CLAUDE_MEM_MAGPIE_CONCURRENCY_URL ?? DEFAULT_CONCURRENCY_URL).trim();
  if (!concurrencyUrl) return true;

  try {
    const res = await fetch(concurrencyUrl, { signal: AbortSignal.any([signal, AbortSignal.timeout(DEFAULT_CONCURRENCY_TIMEOUT_MS)]) });
    if (!res.ok) return true;
    const payload = (await res.json()) as { active?: unknown };
    if (!Array.isArray(payload?.active)) return true;
    let fgGoogleActive = 0;
    for (const item of payload.active) {
      if (!item || typeof item !== 'object') continue;
      const rec = item as Record<string, unknown>;
      const agent = String(rec.agent ?? rec.client ?? '').trim().toLowerCase();
      if (BACKGROUND_AGENT_NAMES.has(agent)) continue;
      const model = String(rec.model ?? '');
      const provider = String(rec.provider ?? '').toLowerCase();
      if (provider === 'antigravity' || model.startsWith('antigravity/') || model.startsWith('bg-') || model.startsWith('group/bg-')) {
        continue;
      }
      if (provider === 'google' || FOREGROUND_GOOGLE_MODEL_RE.test(model)) {
        fgGoogleActive += 1;
        if (fgGoogleActive >= ECO_HYDROGEN_FG_CONCURRENCY_LIMIT) {
          return false;
        }
      }
    }
    return true;
  } catch {
    return true;
  }
}

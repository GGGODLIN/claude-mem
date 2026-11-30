
import { logger } from './logger.js';
import { getRedactionConfig, redactSensitive } from './redaction.js';

const TAG_NAMES = [
  'private',
  'claude-mem-context',
  'system_instruction',
  'system-instruction',
  'persisted-output',
  'system-reminder',
] as const;
type TagName = (typeof TAG_NAMES)[number];

const PRIVATE_TAG_OPEN = '<(private)\\b[^>]*>';
const PRIVATE_TAG_REGEX = new RegExp(`${PRIVATE_TAG_OPEN}|</private>`, 'g');
const STRIP_REGEX = new RegExp(
  `${PRIVATE_TAG_OPEN}|<(${TAG_NAMES.slice(1).join('|')})\\b[^>]*>[\\s\\S]*?</\\2>`,
  'g'
);

export const SYSTEM_REMINDER_REGEX = /<system-reminder>[\s\S]*?<\/system-reminder>/g;

const MAX_TAG_COUNT = 100;

export function stripTags(input: string): { stripped: string; counts: Record<TagName, number> } {
  const counts: Record<TagName, number> = Object.fromEntries(
    TAG_NAMES.map(name => [name, 0])
  ) as Record<TagName, number>;

  // Pair private tags first so an inner close cannot end an outer block.
  const privateSpans: { start: number; end: number }[] = [];
  let depth = 0;
  let privateStart = 0;
  let lastCloseEnd = 0;
  for (const tag of input.matchAll(PRIVATE_TAG_REGEX)) {
    if (tag[1]) {
      if (depth === 0) privateStart = tag.index;
      depth += 1;
    } else if (depth > 0) {
      depth -= 1;
      lastCloseEnd = tag.index + tag[0].length;
      if (depth === 0) privateSpans.push({ start: privateStart, end: lastCloseEnd });
    }
  }
  if (depth > 0 && lastCloseEnd > privateStart) {
    privateSpans.push({ start: privateStart, end: lastCloseEnd });
  }

  STRIP_REGEX.lastIndex = 0;
  let total = 0;
  let cursor = 0;
  let privateIndex = 0;
  let stripped = '';
  let match;
  while ((match = STRIP_REGEX.exec(input)) !== null) {
    let end = STRIP_REGEX.lastIndex;
    if (match[1]) {
      const span = privateSpans[privateIndex];
      if (span?.start !== match.index) continue;
      end = span.end;
    }

    // An earlier tag can consume a private opening while leaving its tail behind.
    while (privateIndex < privateSpans.length && privateSpans[privateIndex].start < end) {
      end = Math.max(end, privateSpans[privateIndex].end);
      privateIndex += 1;
    }

    const name = (match[1] ?? match[2]) as TagName;
    counts[name] += 1;
    total += 1;
    stripped += input.slice(cursor, match.index);
    cursor = end;
    STRIP_REGEX.lastIndex = end;
  }
  stripped += input.slice(cursor);

  if (total > MAX_TAG_COUNT) {
    logger.warn('SYSTEM', 'tag count exceeds limit', undefined, {
      tagCount: total,
      maxAllowed: MAX_TAG_COUNT,
      contentLength: input.length,
    });
  }

  // The single choke point for opt-in secret redaction (CLAUDE_MEM_REDACT_*):
  // every capture path (tool I/O and tool_uses, prompts incl. prompt storage,
  // assistant messages, server-beta events) strips tags through here, so no
  // site can be missed. A no-op while redaction is disabled.
  const redacted = redactSensitive(stripped.trim(), getRedactionConfig()).redacted;
  return { stripped: redacted, counts };
}

export function stripMemoryTags(content: string): string {
  return stripTags(content).stripped;
}

const PROTOCOL_ONLY_TAGS = ['task-notification'] as const;

const PROTOCOL_ONLY_REGEX = new RegExp(
  `^\\s*<(${PROTOCOL_ONLY_TAGS.join('|')})\\b[^>]*>(?:(?!<\\1\\b|</\\1\\b)[\\s\\S])*</\\1>\\s*$`,
);

const MAX_PROTOCOL_PAYLOAD_BYTES = 256 * 1024;

export function isInternalProtocolPayload(text: string): boolean {
  if (!text) return false;
  if (text.length > MAX_PROTOCOL_PAYLOAD_BYTES) return false;
  return PROTOCOL_ONLY_REGEX.test(text);
}

/**
 * The openings of the prompts Codex and the Codex app send, through the same
 * UserPromptSubmit hook as a user turn, for their own helper threads. Each
 * became a claude-mem session and spent observer tokens on Codex's internals.
 * Each pattern is the helper's own opening line, never a phrase a person
 * would type.
 */
const CODEX_INTERNAL_PROMPT_OPENINGS: readonly RegExp[] = [
  // Codex app: names a task.
  /^You are a helpful assistant\. You will be presented with a user prompt, and your job is to provide a short title/,
  // Codex memories: the consolidation pass.
  /^## Memory Writing Agent: Phase 2 \(Consolidation\)/,
  // Codex app: onboarding suggestions.
  /^# Overview\r?\n(?:\r?\n)?Generate 0 to 3 hyperpersonalized suggestions/,
];

/**
 * Whether a prompt is one of Codex's internal helper prompts. Callers apply it
 * only to platformSource 'codex': the same text from any other host is a
 * person's prompt.
 */
export function isCodexInternalPrompt(text: string): boolean {
  const opening = text.trimStart();
  return CODEX_INTERNAL_PROMPT_OPENINGS.some(pattern => pattern.test(opening));
}

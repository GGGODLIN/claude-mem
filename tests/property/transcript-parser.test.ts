import { expect, test } from 'bun:test';
import fc from 'fast-check';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const previousDataDir = process.env.CLAUDE_MEM_DATA_DIR;
process.env.CLAUDE_MEM_DATA_DIR = mkdtempSync(join(tmpdir(), 'claude-mem-property-'));
const parser = await import('../../src/shared/transcript-parser.js').finally(() => {
  if (previousDataDir === undefined) delete process.env.CLAUDE_MEM_DATA_DIR;
  else process.env.CLAUDE_MEM_DATA_DIR = previousDataDir;
});
const { extractLastAssistantTurn, extractLastMessage, extractLastMessageFromJsonl } = parser;

const content = fc.string({ unit: fc.constantFrom('b', '日', '🙂', 'é', '\\', '"', ' ', '\n'), maxLength: 25 })
  .map(text => `response ${text} end`);
const chunkSize = fc.integer({ min: 1, max: 31 });

function jsonl(records: unknown[], newline = '\n'): string {
  return records.map(record => JSON.stringify(record)).join(newline);
}

function withTranscript(run: (write: (body: string) => string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), '.property-transcript-'));
  const path = join(dir, 'transcript.jsonl');
  try {
    run(body => { writeFileSync(path, body); return path; });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('transcript-nonrecord-lines: a syntactically valid non-object record is ignored', () => {
  const nonRecord = fc.oneof(fc.constant(null), fc.boolean(), fc.integer(), fc.string(), fc.array(fc.integer()));
  fc.assert(fc.property(content, fc.array(nonRecord, { maxLength: 6 }), fc.nat(6), (text, noise, at) => {
    const valid = { type: 'assistant', message: { content: text } };
    const unrelated = { type: 'user', message: { content: 'synthetic prompt' } };
    const records = [valid, unrelated, ...noise];
    records.splice(2 + at % (noise.length + 1), 0, null);
    expect(extractLastMessageFromJsonl(jsonl(records), 'assistant', false)).toBe(text);
  }));
});

test('transcript-tail-parity: unknown content does not shadow an older valid tool-only fallback', () => {
  const unknownContent = fc.oneof(fc.integer(), fc.boolean(), fc.constant(null), fc.record({ detail: content }));
  fc.assert(fc.property(
    fc.array(unknownContent, { minLength: 1, maxLength: 4 }), content, chunkSize,
    (malformed, path, width) => withTranscript(write => {
      const tool = { type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Read', input: { file_path: path } }] } };
      const wire = jsonl([tool, ...malformed.map(value => ({ type: 'assistant', message: { content: value } }))]);
      const expected = `[Session ended mid-task. Last tools used: Read(${path})]`;
      expect(extractLastMessageFromJsonl(wire, 'assistant', false)).toBe(expected);
      expect(extractLastMessage(write(wire), 'assistant', false, { initialBytes: width, maxChunkBytes: width })).toBe(expected);
    }),
  ));
});

test('transcript-tail-model: Unicode text and latest model survive independent chunk boundaries', () => {
  fc.assert(fc.property(
    fc.array(content, { minLength: 1, maxLength: 5 }), fc.nat(99), chunkSize, fc.boolean(), fc.boolean(),
    (responses, version, width, crlf, terminated) => withTranscript(write => {
      const model = `example-model-${version}`;
      const records = responses.map(text => ({ type: 'assistant', message: { content: [{ type: 'text', text }] } }));
      const toolOnly = { type: 'assistant', message: { model, content: [{ type: 'tool_use', name: 'Read' }] } };
      const newline = crlf ? '\r\n' : '\n';
      const wire = jsonl([...records, toolOnly, { role: 'user', message: { content: 'later prompt', model: 'other' } }], newline)
        + (terminated ? newline : '');
      const expected = { text: responses.at(-1)!, model };
      const path = write(wire);
      expect(extractLastAssistantTurn(path, false, { initialBytes: width, maxChunkBytes: width })).toEqual(expected);
      expect(extractLastAssistantTurn(path)).toEqual(expected);
    }),
  ));
});

test('transcript-host-roles: equivalent envelopes select the same latest text for each role', () => {
  const record = fc.record({ role: fc.constantFrom('user' as const, 'assistant' as const), text: content });
  fc.assert(fc.property(fc.array(record, { minLength: 1, maxLength: 10 }), records => {
    const byType = jsonl(records.map(({ role, text }) => ({ type: role, message: { content: text } })));
    const byRole = jsonl(records.map(({ role, text }) => ({ role, message: { content: [{ type: 'text', text }] } })));
    const byNode = jsonl(records.map(({ role, text }) => ({ type: role === 'user' ? 'USER_INPUT' : 'PLANNER_RESPONSE', content: text })));
    const byEvent = jsonl(records.map(({ role, text }) => role === 'user'
      ? { type: 'context.append_message', message: { role, content: text } }
      : { type: 'context.append_loop_event', event: { type: 'content.part', part: { type: 'text', text } } }));
    for (const role of ['user', 'assistant'] as const) {
      const expected = records.findLast(record => record.role === role)?.text ?? '';
      for (const wire of [byType, byRole, byNode, byEvent]) {
        expect(extractLastMessageFromJsonl(wire, role, false)).toBe(expected);
      }
    }
  }));
});

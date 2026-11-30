import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import fc from 'fast-check';
import { parseAgentXml } from '../../src/sdk/parser.js';
import { ModeManager } from '../../src/services/domain/ModeManager.js';

const graphemeSegmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' });

function encodeXmlText(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

// Non-empty text without leading/trailing raw whitespace (since XML text nodes are trimmed before entity decoding)
// and without invalid XML 1.0 control characters or CDATA end sequences.
const safeCharArb = fc.oneof(
  fc.constantFrom('&', '<', '>', '"', "'", '/', '.', '-', '_', ' ', 'a', 'B', '0', '9', '日', '本', 'é', '🙂', ':'),
  fc.string({ minLength: 1, maxLength: 1 }).filter(ch => {
    const cp = ch.codePointAt(0) ?? 0;
    return cp >= 0x20 && cp <= 0x7e;
  }),
);

const trimmedNonEmptyTextArb = fc
  .array(safeCharArb, { minLength: 1, maxLength: 30 })
  .map(chars => chars.join('').trim())
  .filter(s => s.length > 0 && !s.includes('<![CDATA[') && !s.startsWith('[**title**:'));

const encodedWhitespaceTokenArb = fc.constantFrom('&#32;', '&#x20;', '&#9;', '&#10;', '&#13;', ' ', '\t', '\n');
const encodedWhitespaceStringArb = fc
  .array(encodedWhitespaceTokenArb, { minLength: 1, maxLength: 6 })
  .map(parts => parts.join(''));

const obsTypeArb = fc.constantFrom('bugfix', 'discovery', 'refactor', 'feature', 'decision', 'change');

describe('sdk/parser property tests', () => {
  let previousMode: unknown;
  let previousModeId: unknown;

  beforeEach(() => {
    const manager = ModeManager.getInstance();
    const state = manager as unknown as { activeMode: unknown; activeModeId: unknown };
    previousMode = state.activeMode;
    previousModeId = state.activeModeId;
    manager.loadMode('code');
  });

  afterEach(() => {
    const state = ModeManager.getInstance() as unknown as { activeMode: unknown; activeModeId: unknown };
    state.activeMode = previousMode;
    state.activeModeId = previousModeId;
  });

  test('observation XML character references round-trip in a single decode pass', () => {
    fc.assert(
      fc.property(
        obsTypeArb,
        trimmedNonEmptyTextArb,
        fc.option(trimmedNonEmptyTextArb, { nil: null }),
        fc.option(trimmedNonEmptyTextArb, { nil: null }),
        fc.array(trimmedNonEmptyTextArb, { minLength: 0, maxLength: 4 }),
        fc.array(trimmedNonEmptyTextArb, { minLength: 0, maxLength: 4 }),
        fc.array(trimmedNonEmptyTextArb, { minLength: 0, maxLength: 4 }),
        (type, title, subtitle, narrative, facts, filesRead, filesModified) => {
          const xml = [
            '<observation>',
            `<type>${type}</type>`,
            `<title>${encodeXmlText(title)}</title>`,
            subtitle !== null ? `<subtitle>${encodeXmlText(subtitle)}</subtitle>` : '',
            narrative !== null ? `<narrative>${encodeXmlText(narrative)}</narrative>` : '',
            `<facts>${facts.map(f => `<fact>${encodeXmlText(f)}</fact>`).join('')}</facts>`,
            `<files_read>${filesRead.map(f => `<file>${encodeXmlText(f)}</file>`).join('')}</files_read>`,
            `<files_modified>${filesModified.map(f => `<file>${encodeXmlText(f)}</file>`).join('')}</files_modified>`,
            '</observation>',
          ].join('\n');

          const parsed = parseAgentXml(xml);
          expect(parsed.valid).toBe(true);
          if (!parsed.valid) return;
          expect(parsed.summary).toBeNull();
          expect(parsed.observations).toHaveLength(1);
          const obs = parsed.observations[0];
          expect(obs.type).toBe(type);
          expect(obs.title).toBe(title);
          expect(obs.subtitle).toBe(subtitle);
          expect(obs.narrative).toBe(narrative);
          expect(obs.facts).toEqual(facts);
          expect(obs.files_read).toEqual(filesRead);
          expect(obs.files_modified).toEqual(filesModified);
        },
      ),
      { numRuns: 100 },
    );
  });

  test('summary XML round-trips across any non-empty subset of the 6 fields including notes-only', () => {
    const fieldNames = ['request', 'investigated', 'learned', 'completed', 'next_steps', 'notes'] as const;
    fc.assert(
      fc.property(
        fc.record({
          request: fc.option(trimmedNonEmptyTextArb, { nil: null }),
          investigated: fc.option(trimmedNonEmptyTextArb, { nil: null }),
          learned: fc.option(trimmedNonEmptyTextArb, { nil: null }),
          completed: fc.option(trimmedNonEmptyTextArb, { nil: null }),
          next_steps: fc.option(trimmedNonEmptyTextArb, { nil: null }),
          notes: fc.option(trimmedNonEmptyTextArb, { nil: null }),
        }).filter(rec => fieldNames.some(k => rec[k] !== null)),
        fields => {
          const inner = fieldNames
            .filter(k => fields[k] !== null)
            .map(k => `<${k}>${encodeXmlText(fields[k]!)}</${k}>`)
            .join('\n');
          const parsed = parseAgentXml(`<summary>\n${inner}\n</summary>`);
          expect(parsed.valid).toBe(true);
          if (!parsed.valid) return;
          expect(parsed.observations).toEqual([]);
          expect(parsed.summary).toEqual(fields);
        },
      ),
      { numRuns: 100 },
    );
  });

  test('decoded whitespace-only summary fields are rejected and whitespace-only array items are omitted', () => {
    const summaryFields = ['request', 'investigated', 'learned', 'completed', 'next_steps', 'notes'] as const;
    fc.assert(
      fc.property(
        fc.constantFrom(...summaryFields),
        encodedWhitespaceStringArb,
        fc.array(fc.oneof(
          encodedWhitespaceStringArb.map(raw => ({ raw, keep: false as const })),
          trimmedNonEmptyTextArb.map(val => ({ raw: encodeXmlText(val), keep: true as const, val })),
        ), { minLength: 1, maxLength: 6 }),
        (field, wsEncoded, items) => {
          const emptySummary = parseAgentXml(`<summary><${field}>${wsEncoded}</${field}></summary>`);
          expect(emptySummary.valid).toBe(false);

          const xml = `<observation><type>discovery</type><title>Anchor</title><facts>${items
            .map(item => `<fact>${item.raw}</fact>`)
            .join('')}</facts><files_read>${items
            .map(item => `<file>${item.raw}</file>`)
            .join('')}</files_read></observation>`;
          const parsed = parseAgentXml(xml);
          expect(parsed.valid).toBe(true);
          if (!parsed.valid) return;
          const expected = items.filter(i => i.keep).map(i => (i as { keep: true; val: string }).val);
          expect(parsed.observations[0].facts).toEqual(expected);
          expect(parsed.observations[0].files_read).toEqual(expected);
        },
      ),
      { numRuns: 100 },
    );
  });

  test('wrapping a valid payload in a single outer xml code fence yields the exact same ParseResult', () => {
    fc.assert(
      fc.property(
        obsTypeArb,
        trimmedNonEmptyTextArb,
        fc.constantFrom('xml', 'XML', ''),
        fc.constantFrom('\n', '\r\n'),
        fc.constantFrom('', '  ', '\n'),
        (type, title, lang, eol, pad) => {
          const raw = `<observation><type>${type}</type><title>${encodeXmlText(title)}</title></observation>`;
          const fenced = `${pad}\`\`\`${lang}${eol}${raw}${eol}\`\`\`${pad}`;
          expect(parseAgentXml(fenced)).toEqual(parseAgentXml(raw));
        },
      ),
      { numRuns: 80 },
    );
  });

  test('concepts are truncated at first colon, trimmed, non-empty, and never duplicate observation type', () => {
    fc.assert(
      fc.property(
        obsTypeArb,
        fc.array(
          fc.oneof(
            obsTypeArb,
            fc.tuple(trimmedNonEmptyTextArb, trimmedNonEmptyTextArb).map(([a, b]) => `${a}: ${b}`),
            trimmedNonEmptyTextArb.map(b => `: ${b}`),
            trimmedNonEmptyTextArb,
          ),
          { minLength: 1, maxLength: 6 },
        ),
        (type, rawConcepts) => {
          const xml = `<observation><type>${type}</type><title>T</title><concepts>${rawConcepts
            .map(c => `<concept>${encodeXmlText(c)}</concept>`)
            .join('')}</concepts></observation>`;
          const parsed = parseAgentXml(xml);
          expect(parsed.valid).toBe(true);
          if (!parsed.valid) return;
          for (const concept of parsed.observations[0].concepts) {
            expect(concept.length).toBeGreaterThan(0);
            expect(concept).toBe(concept.trim());
            expect(concept).not.toContain(':');
            expect(concept).not.toBe(type);
          }
        },
      ),
      { numRuns: 80 },
    );
  });

  test('label-wrapped title unwrapping strips only complete [**title**: ...] wrappers', () => {
    fc.assert(
      fc.property(
        trimmedNonEmptyTextArb.filter(s => !s.includes(']')),
        inner => {
          const wrappedXml = `<observation><type>discovery</type><title>[**title**: ${encodeXmlText(inner)}]</title></observation>`;
          const parsed = parseAgentXml(wrappedXml);
          expect(parsed.valid).toBe(true);
          if (!parsed.valid) return;
          expect(parsed.observations[0].title).toBe(inner);

          const bracketed = `[${inner}]`;
          const bracketedXml = `<observation><type>discovery</type><title>${encodeXmlText(bracketed)}</title></observation>`;
          const parsedBracketed = parseAgentXml(bracketedXml);
          expect(parsedBracketed.valid).toBe(true);
          if (!parsedBracketed.valid) return;
          expect(parsedBracketed.observations[0].title).toBe(bracketed);
        },
      ),
      { numRuns: 80 },
    );
  });

  test('unstructured observation fallback caps title at 120 graphemes and reports sorted lowercase schemaDrift', () => {
    const graphemeAtomArb = fc.constantFrom('a', 'Z', '0', 'é', 'é', '👨‍👩‍👧‍👦', '🙂', '日');
    const driftTagArb = fc.constantFrom('kind', 'Detail', 'summary_text', 'Body', 'extra-field');
    fc.assert(
      fc.property(
        fc.array(graphemeAtomArb, { minLength: 10, maxLength: 160 }).map(a => a.join('')),
        fc.array(driftTagArb, { minLength: 1, maxLength: 3 }),
        (line, tags) => {
          const openTags = tags.map(t => `<${t}>`).join('');
          const closeTags = [...tags].reverse().map(t => `</${t}>`).join('');
          const xml = `<observation><type>discovery</type>${openTags}${line}${closeTags}</observation>`;
          const parsed = parseAgentXml(xml);
          expect(parsed.valid).toBe(true);
          if (!parsed.valid) return;
          const title = parsed.observations[0].title ?? '';
          const graphemes = Array.from(graphemeSegmenter.segment(title), s => s.segment);
          expect(graphemes.length).toBeLessThanOrEqual(120);
          // No lone UTF-16 surrogates from splitting a surrogate pair
          expect(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(title)).toBe(false);
          const expectedDrift = [...new Set(tags.map(t => t.toLowerCase()))].sort();
          expect(parsed.schemaDrift).toEqual(expectedDrift);
        },
      ),
      { numRuns: 60 },
    );
  });

  test('unstructured observation salvage decodes XML character references like structured fields', () => {
    const entityBearingTextArb = fc
      .tuple(
        fc.stringMatching(/^[A-Za-z0-9]{1,8}$/),
        fc.constantFrom('&', '<', '>', '"', "'"),
        fc.stringMatching(/^[A-Za-z0-9]{1,8}$/),
      )
      .map(([a, sym, b]) => `${a} ${sym} ${b}`);

    fc.assert(
      fc.property(entityBearingTextArb, text => {
        const xml = `<observation><type>discovery</type><detail>${encodeXmlText(text)}</detail></observation>`;
        const parsed = parseAgentXml(xml);
        expect(parsed.valid).toBe(true);
        if (!parsed.valid) return;
        expect(parsed.observations[0].title).toBe(text);
      }),
      { numRuns: 50 },
    );
  });
});

import { describe, expect, test } from 'bun:test';
import fc from 'fast-check';
import {
  stripTags,
  stripMemoryTags,
  isInternalProtocolPayload,
  isCodexInternalPrompt,
} from '../../src/utils/tag-stripping.js';
import {
  redactSensitive,
  redactJsonStrings,
  loadRedactionConfig,
  hasRedactionMarker,
  type RedactionConfig,
} from '../../src/utils/redaction.js';
import {
  CONTEXT_TAG_OPEN,
  CONTEXT_TAG_CLOSE,
  findContextBlockRange,
} from '../../src/utils/context-injection.js';
import { replaceTaggedContent } from '../../src/utils/claude-md-utils.js';

const STRIPPED_TAGS = [
  'private',
  'claude-mem-context',
  'system_instruction',
  'system-instruction',
  'persisted-output',
  'system-reminder',
] as const;

// Prose free of angle brackets so it never accidentally forms tags
const plainProseArb = fc
  .stringMatching(/^[A-Za-z0-9 .,;:!?()\[\]{}\/_\-\n]{0,30}$/);

const nonEmptyProseArb = fc
  .stringMatching(/^[A-Za-z0-9][A-Za-z0-9 .,;:!?_\-]{0,20}[A-Za-z0-9]$/);

const tagAttrArb = fc.constantFrom('', ' id="1"', ' data-source="hook"', ' type="note"');

const awsKeyArb = fc.stringMatching(/^AKIA[0-9A-Z]{16}$/);
const githubPatArb = fc.stringMatching(/^ghp_[A-Za-z0-9]{36}$/);
const anthropicKeyArb = fc.stringMatching(/^sk-ant-[A-Za-z0-9_-]{23}[A-Za-z0-9]$/);
const openaiKeyArb = fc.stringMatching(/^sk-[A-Za-z0-9]{24}$/).filter(s => !s.startsWith('sk-ant-'));
const stripeKeyArb = fc.stringMatching(/^sk_live_[A-Za-z0-9]{24}$/);
const googleKeyArb = fc.stringMatching(/^AIza[0-9A-Za-z_-]{34}[0-9A-Za-z]$/);
const cmemKeyArb = fc.stringMatching(/^cmem_[A-Za-z0-9_-]{36}$/);

// Valid base64url Google API keys (AIza + 35 chars from [0-9A-Za-z_-]) may end in '-'
const googleKeyEndingWithHyphenArb = fc.stringMatching(/^AIza[0-9A-Za-z_-]{34}-$/);

const secretArb = fc.oneof(
  awsKeyArb,
  githubPatArb,
  anthropicKeyArb,
  openaiKeyArb,
  stripeKeyArb,
  googleKeyArb,
  cmemKeyArb,
);

const enabledRedactionConfig: RedactionConfig = {
  enabled: true,
  disabledBuiltinPatterns: [],
  customPatterns: [],
  logMatches: false,
};

describe('tag-stripping, redaction, and context-injection property tests', () => {
  test('stripTags removes all non-nested tagged spans, reports exact per-tag counts, and is idempotent', () => {
    const segmentArb = fc.oneof(
      plainProseArb.map(text => ({ kind: 'prose' as const, text })),
      fc.record({
        kind: fc.constant('tag' as const),
        name: fc.constantFrom(...STRIPPED_TAGS),
        attr: tagAttrArb,
        body: plainProseArb,
      }),
    );

    fc.assert(
      fc.property(fc.array(segmentArb, { minLength: 0, maxLength: 10 }), segments => {
        const input = segments
          .map(s => (s.kind === 'prose' ? s.text : `<${s.name}${s.attr}>${s.body}</${s.name}>`))
          .join('');
        const expectedProse = segments
          .filter(s => s.kind === 'prose')
          .map(s => s.text)
          .join('')
          .trim();

        const expectedCounts: Record<string, number> = Object.fromEntries(
          STRIPPED_TAGS.map(t => [t, 0]),
        );
        for (const s of segments) {
          if (s.kind === 'tag') expectedCounts[s.name] += 1;
        }

        const result = stripTags(input);
        expect(result.stripped).toBe(expectedProse);
        expect(result.counts).toEqual(expectedCounts);
        expect(stripMemoryTags(result.stripped)).toBe(result.stripped);
      }),
      { numRuns: 100 },
    );
  });

  test('stripTags removes entire nested <private> blocks without leaking outer tail content', () => {
    fc.assert(
      fc.property(
        nonEmptyProseArb,
        nonEmptyProseArb,
        nonEmptyProseArb,
        nonEmptyProseArb,
        (pubBefore, innerSecret, outerTailSecret, pubAfter) => {
          fc.pre(!pubBefore.includes(outerTailSecret) && !pubAfter.includes(outerTailSecret));
          const input = `${pubBefore} <private>prefix <private>${innerSecret}</private> ${outerTailSecret}</private> ${pubAfter}`;
          const { stripped } = stripTags(input);
          expect(stripped).not.toContain(innerSecret);
          expect(stripped).not.toContain(outerTailSecret);
          expect(stripped).not.toContain('</private>');
          expect(stripped).toContain(pubBefore);
          expect(stripped).toContain(pubAfter);
        },
      ),
      { numRuns: 50 },
    );
  });

  test('isInternalProtocolPayload accepts standalone task-notification and rejects user prose around it', () => {
    fc.assert(
      fc.property(
        plainProseArb,
        tagAttrArb,
        nonEmptyProseArb,
        fc.constantFrom('', '  ', '\n\t'),
        (body, attr, userText, ws) => {
          const standalone = `${ws}<task-notification${attr}>${body}</task-notification>${ws}`;
          expect(isInternalProtocolPayload(standalone)).toBe(true);

          const withPrefix = `${userText} <task-notification${attr}>${body}</task-notification>`;
          const withSuffix = `<task-notification${attr}>${body}</task-notification> ${userText}`;
          expect(isInternalProtocolPayload(withPrefix)).toBe(false);
          expect(isInternalProtocolPayload(withSuffix)).toBe(false);
        },
      ),
      { numRuns: 80 },
    );
  });

  test('isCodexInternalPrompt ignores arbitrary non-helper user prompts and handles leading whitespace on helper openings', () => {
    const helperOpeningArb = fc.constantFrom(
      'You are a helpful assistant. You will be presented with a user prompt, and your job is to provide a short title',
      '## Memory Writing Agent: Phase 2 (Consolidation)',
      '# Overview\n\nGenerate 0 to 3 hyperpersonalized suggestions',
      '# Overview\r\n\r\nGenerate 0 to 3 hyperpersonalized suggestions',
    );
    fc.assert(
      fc.property(
        helperOpeningArb,
        fc.constantFrom('', '  ', '\n\t  '),
        plainProseArb,
        (opening, pad, tail) => {
          expect(isCodexInternalPrompt(`${pad}${opening}\n${tail}`)).toBe(true);
          expect(isCodexInternalPrompt(`User note: ${opening}`)).toBe(false);
        },
      ),
      { numRuns: 60 },
    );
  });

  test('redactSensitive removes built-in secrets, marks output, and is idempotent', () => {
    fc.assert(
      fc.property(
        plainProseArb,
        secretArb,
        plainProseArb,
        (before, secret, after) => {
          const input = `${before} ${secret} ${after}`;
          const first = redactSensitive(input, enabledRedactionConfig);
          expect(first.oversize).toBe(false);
          expect(first.redacted).not.toContain(secret);
          expect(hasRedactionMarker(first.redacted)).toBe(true);
          const totalMatches = Object.values(first.counts).reduce((a, b) => a + b, 0);
          expect(totalMatches).toBeGreaterThanOrEqual(1);

          // Idempotence
          const second = redactSensitive(first.redacted, enabledRedactionConfig);
          expect(second.redacted).toBe(first.redacted);
        },
      ),
      { numRuns: 100 },
    );
  });

  test('redactSensitive redacts valid Google API keys whose 35th base64url char is a hyphen', () => {
    fc.assert(
      fc.property(
        plainProseArb,
        googleKeyEndingWithHyphenArb,
        plainProseArb,
        (before, secret, after) => {
          const input = `${before} ${secret} ${after}`;
          const res = redactSensitive(input, enabledRedactionConfig);
          expect(res.redacted).not.toContain(secret);
          expect(res.counts.google_api_key).toBe(1);
        },
      ),
      { numRuns: 50 },
    );
  });

  test('redactSensitive ignores invalid custom regexes and disabled configs leave input untouched', () => {
    const invalidRegexArb = fc.constantFrom('[unclosed', '(unclosed', '*invalid', '(?P<bad>x)');
    fc.assert(
      fc.property(
        secretArb,
        invalidRegexArb,
        (secret, badRegex) => {
          const disabled = redactSensitive(secret, { enabled: false });
          expect(disabled.redacted).toBe(secret);
          expect(disabled.counts).toEqual({});

          const withBadCustom = redactSensitive(`token=${secret}`, {
            enabled: true,
            customPatterns: [{ name: 'bad', regex: badRegex }],
          });
          expect(withBadCustom.redacted).not.toContain(secret);
        },
      ),
      { numRuns: 50 },
    );
  });

  test('redactJsonStrings redacts secrets at arbitrary depth without mutating caller input', () => {
    fc.assert(
      fc.property(
        secretArb,
        secretArb,
        fc.integer({ min: 0, max: 100 }),
        (s1, s2, num) => {
          const original = {
            top: `key=${s1}`,
            nested: { list: [num, true, null, { deep: `tok=${s2}` }] },
          };
          const snapshot = JSON.stringify(original);
          const result = redactJsonStrings(original, enabledRedactionConfig);

          expect(JSON.stringify(original)).toBe(snapshot);
          const serialized = JSON.stringify(result);
          expect(serialized).not.toContain(s1);
          expect(serialized).not.toContain(s2);
          expect(result.nested.list[0]).toBe(num);
          expect(result.nested.list[1]).toBe(true);
          expect(result.nested.list[2]).toBeNull();
        },
      ),
      { numRuns: 60 },
    );
  });

  test('loadRedactionConfig never throws on malformed or non-array custom pattern JSON', () => {
    fc.assert(
      fc.property(
        fc.oneof(fc.string({ maxLength: 60 }), fc.constantFrom('{}', 'null', '42', '"str"', '[{"name":1}]', '[null]')),
        fc.constantFrom('true', 'false', '', 'TRUE', '1'),
        (rawPatterns, enabledFlag) => {
          const cfg = loadRedactionConfig({
            CLAUDE_MEM_REDACT_ENABLED: enabledFlag,
            CLAUDE_MEM_REDACT_CUSTOM_PATTERNS: rawPatterns,
          });
          expect(typeof cfg.enabled).toBe('boolean');
          expect(Array.isArray(cfg.customPatterns)).toBe(true);
          expect(Array.isArray(cfg.disabledBuiltinPatterns)).toBe(true);
        },
      ),
      { numRuns: 80 },
    );
  });

  test('findContextBlockRange obeys strict pairing invariants across arbitrary stray open and close tags', () => {
    const pieceArb = fc.oneof(
      plainProseArb,
      fc.constant(CONTEXT_TAG_OPEN),
      fc.constant(CONTEXT_TAG_CLOSE),
    );
    fc.assert(
      fc.property(fc.array(pieceArb, { minLength: 0, maxLength: 14 }).map(a => a.join('')), content => {
        const range = findContextBlockRange(content);
        if (range === null) {
          const firstOpen = content.indexOf(CONTEXT_TAG_OPEN);
          if (firstOpen !== -1) {
            expect(content.indexOf(CONTEXT_TAG_CLOSE, firstOpen + CONTEXT_TAG_OPEN.length)).toBe(-1);
          }
          return;
        }
        expect(range.start).toBeGreaterThanOrEqual(0);
        expect(range.end).toBeLessThanOrEqual(content.length);
        expect(range.start).toBeLessThan(range.end);

        const slice = content.slice(range.start, range.end);
        expect(slice.startsWith(CONTEXT_TAG_OPEN)).toBe(true);
        expect(slice.endsWith(CONTEXT_TAG_CLOSE)).toBe(true);

        const interior = slice.slice(CONTEXT_TAG_OPEN.length, slice.length - CONTEXT_TAG_CLOSE.length);
        expect(interior).not.toContain(CONTEXT_TAG_OPEN);
        expect(interior).not.toContain(CONTEXT_TAG_CLOSE);
      }),
      { numRuns: 150 },
    );
  });

  test('replaceTaggedContent preserves surrounding user prose with unpaired stray tags and converges across repeated updates', () => {
    // Only unpaired stray tags in prefix: stray closing tags may appear before any stray opening tags,
    // never forming a complete <claude-mem-context>...</claude-mem-context> block before the managed block.
    const strayPrefixArb = fc
      .tuple(
        fc.array(fc.oneof(nonEmptyProseArb, fc.constant(`mentions ${CONTEXT_TAG_CLOSE} in prose`)), { minLength: 0, maxLength: 2 }),
        fc.array(fc.oneof(nonEmptyProseArb, fc.constant(`mentions ${CONTEXT_TAG_OPEN} in prose`)), { minLength: 1, maxLength: 2 }),
      )
      .map(([closes, opens]) => [...closes, ...opens].join('\n'));

    fc.assert(
      fc.property(
        strayPrefixArb,
        plainProseArb,
        fc.array(nonEmptyProseArb, { minLength: 2, maxLength: 5 }),
        (prefixWithStrayTags, suffix, bodies) => {
          const initial = `${prefixWithStrayTags}\n\n${CONTEXT_TAG_OPEN}\nold\n${CONTEXT_TAG_CLOSE}\n${suffix}`;
          let doc = initial;
          for (const body of bodies) {
            doc = replaceTaggedContent(doc, body);
          }
          const lastBody = bodies[bodies.length - 1];
          // Multi-step convergence: N updates equals a single update with the final body
          expect(doc).toBe(replaceTaggedContent(initial, lastBody));
          // Idempotence
          expect(replaceTaggedContent(doc, lastBody)).toBe(doc);
          // Surrounding prose preserved verbatim
          expect(doc.startsWith(`${prefixWithStrayTags}\n\n`)).toBe(true);
          expect(doc.endsWith(`\n${suffix}`)).toBe(true);
        },
      ),
      { numRuns: 80 },
    );
  });
});

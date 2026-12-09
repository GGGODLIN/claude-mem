import { expect, test } from 'bun:test';
import fc from 'fast-check';
import type { CodeSymbol, FoldedFile } from '../../src/services/smart-file-read/parser.js';
import { mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const previousDataDir = process.env.CLAUDE_MEM_DATA_DIR;
process.env.CLAUDE_MEM_DATA_DIR = mkdtempSync(join(tmpdir(), 'claude-mem-property-'));
const parser = await import('../../src/services/smart-file-read/parser.js').finally(() => {
  if (previousDataDir === undefined) delete process.env.CLAUDE_MEM_DATA_DIR;
  else process.env.CLAUDE_MEM_DATA_DIR = previousDataDir;
});
const { formatAvailableSymbols, matchScore, qualifySymbolName } = parser;

const identifier = fc.string({ unit: fc.constantFrom('a', 'b', 'c', 'd', 'm', 'n', '漢', '𝛼'), minLength: 1, maxLength: 14 });

function symbol(name: string, kind: CodeSymbol['kind'], children?: CodeSymbol[]): CodeSymbol {
  return { name, kind, lineStart: 0, lineEnd: 0, signature: name, exported: false, children };
}

function outline(symbols: CodeSymbol[], language = 'typescript'): FoldedFile {
  return { filePath: 'synthetic.ts', language, symbols, imports: [], totalLines: 1, foldedTokenEstimate: 0 };
}

test('outline-unicode-relevance: separated Unicode code points match as a subsequence', () => {
  const letter = fc.constantFrom('a', 'q', '漢', '𝛼', '𝛽', '𐐷');
  const astral = fc.constantFrom('𝛼', '𝛽', '𐐷');
  fc.assert(fc.property(astral, fc.array(letter, { minLength: 1, maxLength: 7 }), fc.nat(8), (first, tail, padding) => {
    const letters = [first, ...tail];
    const query = letters.join('');
    expect(matchScore(query, [query])).toBeGreaterThan(matchScore(`#${query}#`, [query]));
    expect(matchScore(letters.join('-'.repeat(1 + padding)), [query])).toBe(1);
    expect(matchScore(letters.slice(1).join('-'), [query])).toBe(0);
  }));
});

test('outline-hint-ties: equally relevant hints retain roots followed by qualified descendants', () => {
  const roots = fc.uniqueArray(identifier, { minLength: 1, maxLength: 5 });
  fc.assert(fc.property(roots, identifier, (names, child) => {
    const file = outline(names.map(name => symbol(name, 'class', [symbol(child, 'method')])));
    const expected = [
      ...names.map(name => `  - ${name} (class)`),
      ...names.map(name => `  - ${name}.${child} (method)`),
    ];
    expect(formatAvailableSymbols(file, 'Ω')).toBe(expected.join('\n'));
  }));
});

test('outline-hint-budget: multibyte symbols keep the byte cap and favor a relevant late root', () => {
  const multibyte = fc.string({ unit: fc.constantFrom('鳥', '漢', '𝛼', '🙂'), minLength: 7, maxLength: 21 });
  fc.assert(fc.property(
    fc.array(multibyte, { minLength: 42, maxLength: 60 }), identifier, (names, suffix) => {
      const target = `needle${suffix}`;
      const file = outline([...names.map((name, i) => symbol(`${name}${i}`, 'function')), symbol(target, 'function')]);
      const hints = formatAvailableSymbols(file, target);
      expect(Buffer.byteLength(hints)).toBeLessThanOrEqual(1024);
      expect(hints.split('\n')[0]).toBe(`  - ${target} (function)`);
      expect(hints.split('\n').at(-1)).toContain('more symbols omitted');
    },
  ));
});

test('outline-qualified-css: CSS owner qualification preserves literal dots and backslashes', () => {
  const selector = fc.array(identifier, { minLength: 2, maxLength: 4 });
  fc.assert(fc.property(fc.constantFrom('css', 'scss'), selector, selector, (language, scope, child) => {
    const parent = scope.join('.');
    const segment = child.join('\\.');
    const qualifiedParent = qualifySymbolName(parent, undefined, language);
    const qualified = qualifySymbolName(segment, qualifiedParent, language);
    expect(qualifiedParent).toBe(scope.join('\\.'));
    expect(qualified).toBe(`${qualifiedParent}.${child.join('\\\\\\.')}`);
    expect(qualified).not.toBe(qualifySymbolName(segment.replaceAll('\\.', '.'), qualifiedParent, language));
  }));
});

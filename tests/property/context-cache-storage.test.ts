import { expect, spyOn, test } from 'bun:test';
import fc from 'fast-check';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const previousDataDir = process.env.CLAUDE_MEM_DATA_DIR;
process.env.CLAUDE_MEM_DATA_DIR = mkdtempSync(join(tmpdir(), 'claude-mem-property-'));
const [cache, { logger }] = await Promise.all([
  import('../../src/shared/context-cache.js'), import('../../src/utils/logger.js'),
]).finally(() => {
  if (previousDataDir === undefined) delete process.env.CLAUDE_MEM_DATA_DIR;
  else process.env.CLAUDE_MEM_DATA_DIR = previousDataDir;
});

const name = fc.string({ unit: fc.constantFrom('a', 'b', 'c', '-', '漢'), minLength: 1, maxLength: 8 });
const projects = fc.uniqueArray(name, { minLength: 1, maxLength: 4 });
const body = fc.string({ unit: fc.constantFrom('o', ' ', '\n', '漢', '🙂', '⟦'), maxLength: 32 });
const epoch = fc.integer({ min: 1_700_000_000_000, max: 1_900_000_000_000 });

function isolatedCache(run: () => void): void {
  const dataDir = mkdtempSync(join(tmpdir(), '.property-context-'));
  const previous = process.env.CLAUDE_MEM_DATA_DIR;
  const warn = spyOn(logger, 'warn').mockImplementation(() => {});
  const debug = spyOn(logger, 'debug').mockImplementation(() => {});
  process.env.CLAUDE_MEM_DATA_DIR = dataDir;
  try {
    run();
  } finally {
    if (previous === undefined) delete process.env.CLAUDE_MEM_DATA_DIR;
    else process.env.CLAUDE_MEM_DATA_DIR = previous;
    warn.mockRestore();
    debug.mockRestore();
    rmSync(dataDir, { recursive: true, force: true });
  }
}

test('context-cache-lifecycle: equivalent request keys share writes, expiry and removal', () => {
  fc.assert(fc.property(projects, body, body, epoch, fc.boolean(), (names, text, second, now, colors) => isolatedCache(() => {
    const keys = cache.contextCacheKeys(names, undefined, colors, '/synthetic/worktree');
    const equivalent = cache.contextCacheKeys(names.map(name => ` ${name} `).concat(' '), undefined, colors, '/synthetic/worktree');
    const different = cache.contextCacheKeys(names, undefined, !colors, '/synthetic/worktree');
    expect(cache.readContextCache(keys, now)).toBeNull();
    cache.writeContextCache(keys, text, now);
    const maxAge = cache.CONTEXT_CACHE_MAX_AGE_MS;
    expect(cache.readContextCache(equivalent, now + maxAge)?.body).toBe(text);
    expect(cache.readContextCache(equivalent, now + maxAge + 1)).toBeNull();
    expect(cache.readContextCache(different, now)).toBeNull();
    cache.writeContextCache(equivalent, second, now + maxAge);
    expect(cache.readContextCache(keys, now + maxAge + 1)?.body).toBe(second);
    cache.removeContextCache(equivalent);
    expect(cache.readContextCache(keys, now + maxAge + 1)).toBeNull();
  })));
});

test('context-cache-corrupt-root: valid JSON with a non-record root takes the documented live path', () => {
  const nonRecord = fc.oneof(fc.boolean(), fc.integer(), fc.string(), fc.array(fc.integer()), fc.constant(null));
  fc.assert(fc.property(projects, epoch, nonRecord, (names, now, shape) => isolatedCache(() => {
    const keys = cache.contextCacheKeys(names, undefined, false);
    cache.writeContextCache(keys, 'synthetic context', now);
    writeFileSync(cache.contextCacheFilePath(keys), JSON.stringify(shape));
    expect(cache.readContextCache(keys, now)).toBeNull();
  })));
});

test('context-cache-corrupt-keys: malformed project lists in a cached file take the live path', () => {
  const brokenProjects = fc.oneof(fc.integer(), fc.string(), fc.constant(null), fc.record({ unexpected: name }));
  fc.assert(fc.property(projects, epoch, brokenProjects, (names, now, badProjects) => isolatedCache(() => {
    const keys = cache.contextCacheKeys(names, undefined, false);
    cache.writeContextCache(keys, 'synthetic context', now);
    writeFileSync(cache.contextCacheFilePath(keys), JSON.stringify({
      renderedAtEpochMs: now,
      keys: { ...keys, projects: badProjects },
      body: 'synthetic context',
      placeholderNonce: cache.CONTEXT_PLACEHOLDER_NONCE,
    }));
    expect(cache.readContextCache(keys, now)).toBeNull();
  })));
});

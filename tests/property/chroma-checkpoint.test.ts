import { expect, test } from 'bun:test';
import fc from 'fast-check';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { DocKind } from '../../src/services/sync/ChromaSyncState.js';
import { tmpdir } from 'node:os';

const previousDataDir = process.env.CLAUDE_MEM_DATA_DIR;
process.env.CLAUDE_MEM_DATA_DIR ??= mkdtempSync(join(tmpdir(), 'claude-mem-property-'));
const { ChromaSyncState: state } = await import('../../src/services/sync/ChromaSyncState.js').finally(() => {
  if (previousDataDir === undefined) delete process.env.CLAUDE_MEM_DATA_DIR;
  else process.env.CLAUDE_MEM_DATA_DIR = previousDataDir;
});

const kinds = ['observations', 'summaries', 'prompts'] as const;
const identifier = fc.integer({ min: 1, max: 20 });
const invalidId = fc.oneof(fc.integer({ min: -100, max: -1 }), fc.nat(100).map(n => n + 0.5), fc.constant(2 ** 53));

function withCheckpoint(run: (path: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), '.property-chroma-state-'));
  const previous = process.env.CLAUDE_MEM_DATA_DIR;
  process.env.CLAUDE_MEM_DATA_DIR = dir;
  state.resetCacheForTests();
  try { run(join(dir, 'chroma-sync-state.json')); } finally {
    state.resetCacheForTests();
    if (previous === undefined) delete process.env.CLAUDE_MEM_DATA_DIR;
    else process.env.CLAUDE_MEM_DATA_DIR = previous;
    rmSync(dir, { recursive: true, force: true });
  }
}

test('chroma-checkpoint-operations: pending IDs and successful watermarks agree through restarts', () => {
  const operation = fc.record({
    project: fc.constantFrom('synthetic-a', 'synthetic-b'),
    kind: fc.constantFrom(...kinds),
    action: fc.constantFrom('pending', 'bump', 'clear', 'restart'),
    id: identifier,
  });
  fc.assert(fc.property(fc.array(operation, { minLength: 4, maxLength: 22 }), operations => withCheckpoint(() => {
    const newProgress = () => ({ updated: 0, pending: new Set<number>() });
    const progress = new Map(['synthetic-a', 'synthetic-b'].map(project => [project, {
      observations: newProgress(), summaries: newProgress(), prompts: newProgress(),
    }]));
    for (const { project, kind, action, id } of operations) {
      const model = progress.get(project)![kind];
      if (action === 'pending') {
        model.pending.add(id);
        state.markPending(project, kind, [id, id]);
      } else if (action === 'bump') {
        model.updated = Math.max(model.updated, id);
        model.pending.delete(id);
        state.bump(project, kind, id);
      } else if (action === 'clear') {
        model.pending.delete(id);
        state.clearPending(project, kind, [id]);
      } else {
        state.resetCacheForTests();
      }
      for (const [name, byKind] of progress) {
        for (const category of kinds) {
          expect(state.get(name)[category]).toBe(byKind[category].updated);
          expect(state.getPending(name, category)).toEqual([...byKind[category].pending].sort((a, b) => a - b));
        }
      }
    }
  })), { numRuns: 45 });
});

test('chroma-checkpoint-corrupt-ids: impossible row IDs cannot become durable progress or pending work', () => {
  fc.assert(fc.property(fc.constantFrom(...kinds), invalidId, identifier, fc.boolean(), (kind, invalid, valid, bom) => withCheckpoint(path => {
    const other: DocKind = kind === 'observations' ? 'summaries' : 'observations';
    const checkpoint = { project: { [kind]: invalid, [other]: valid, pending: { [kind]: [valid, invalid, valid] } } };
    writeFileSync(path, (bom ? '﻿' : '') + JSON.stringify(checkpoint));
    expect(state.get('project')[other]).toBe(valid);
    expect(state.get('project')[kind]).toBe(0);
    expect(state.getPending('project', kind)).toEqual([valid]);
    state.bump('project', kind, valid);
    state.resetCacheForTests();
    expect(state.get('project')[kind]).toBe(valid);
    expect(state.getPending('project', kind)).toEqual([]);
  })));
});

test('chroma-checkpoint-rebuild: a rebuild resets progress but keeps its flag through restarts until completion', () => {
  fc.assert(fc.property(fc.constantFrom(...kinds), identifier, identifier, (kind, originalId, rebuildId) => withCheckpoint(() => {
    state.bump('first', kind, originalId);
    state.bump('second', kind, originalId);
    state.markAllForRebuild();
    state.resetForRebuild('first');
    state.resetCacheForTests();
    expect(state.get('first')[kind]).toBe(0);
    expect(state.isRebuildPending('first')).toBe(true);
    expect(state.get('second')[kind]).toBe(originalId);
    expect(state.isRebuildPending('second')).toBe(true);
    state.bump('first', kind, rebuildId);
    state.finishRebuild('first');
    state.resetCacheForTests();
    expect(state.isRebuildPending('first')).toBe(false);
    expect(state.get('first')[kind]).toBe(rebuildId);
    expect(state.isRebuildPending('second')).toBe(true);
  })), { numRuns: 45 });
});

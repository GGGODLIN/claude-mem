import { expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import fc from 'fast-check';
import { UpdateMemoryItemSchema, type MemoryItem } from '../../src/core/schemas/memory-item.js';
import { MemoryItemsRepository } from '../../src/storage/sqlite/memory-items.js';
import { ProjectsRepository } from '../../src/storage/sqlite/projects.js';

const content = fc.string({ unit: fc.constantFrom('a', 'z', '漢', '🙂', '&', ' ', '\n'), maxLength: 14 }).map(s => `text${s}`);
const values = fc.array(content, { maxLength: 4 });

function withMemory(run: (items: MemoryItemsRepository, projectId: string, otherId: string) => void): void {
  const db = new Database(':memory:');
  try {
    const projects = new ProjectsRepository(db);
    const project = projects.create({ name: 'Synthetic project' });
    const other = projects.create({ name: 'Unrelated project' });
    run(new MemoryItemsRepository(db), project.id, other.id);
  } finally {
    db.close();
  }
}

test('memory-patch-sequence: omitted, null and empty values compose across updates', () => {
  const maybeText = fc.option(content, { nil: null });
  const patch = fc.record({
    title: maybeText,
    subtitle: maybeText,
    text: fc.oneof(maybeText, fc.constant('')),
    narrative: fc.oneof(maybeText, fc.constant('')),
    facts: values,
    concepts: values,
    filesRead: values,
    filesModified: values,
    metadata: fc.record({ note: content, seen: fc.boolean() }),
  }, { requiredKeys: [] });
  fc.assert(fc.property(content, values, fc.array(patch, { minLength: 1, maxLength: 8 }), (title, facts, patches) => withMemory((items, projectId) => {
    const initial = items.create({ projectId, kind: 'manual', type: 'note', title, narrative: title, facts });
    let expected: Partial<MemoryItem> = { ...initial };
    delete expected.updatedAtEpoch;
    for (const input of patches) {
      const parsed = UpdateMemoryItemSchema.parse(input);
      expect(parsed).toEqual(input);
      expected = { ...expected, ...input };
      expect(items.update(initial.id, parsed)).toMatchObject(expected);
      expect(items.getById(initial.id)).toMatchObject(expected);
    }
  })));
});

test('memory-fts-update: indexed fields track edits and project scope', () => {
  const indexedField = fc.constantFrom('title', 'subtitle', 'text', 'narrative', 'facts', 'concepts');
  const term = fc.nat(10_000).map(n => `searchtoken${n}`);
  fc.assert(fc.property(indexedField, fc.uniqueArray(term, { minLength: 2, maxLength: 2 }), (field, [before, after]) => withMemory((items, projectId, otherId) => {
    const value = (word: string) => field === 'facts' || field === 'concepts' ? [word] : word;
    const common = { kind: 'manual' as const, type: 'note' };
    const first = items.create({ ...common, projectId, [field]: value(before) });
    const foreign = items.create({ ...common, projectId: otherId, [field]: value(before) });
    const ids = (project: string, query: string) => items.search(project, query).map(item => item.id);
    expect(ids(projectId, before)).toEqual([first.id]);
    items.update(first.id, { [field]: value(after) });
    expect(ids(projectId, before)).toEqual([]);
    expect(ids(projectId, after)).toEqual([first.id]);
    expect(ids(otherId, before)).toEqual([foreign.id]);
    items.update(first.id, { [field]: field === 'facts' || field === 'concepts' ? [] : null });
    expect(ids(projectId, after)).toEqual([]);
  })));
});

test('memory-fts-symbol-boundaries: adjacent compatibility symbols keep their independent search constraint', () => {
  const prefix = fc.string({ unit: fc.constantFrom('a', 'b', 'c', 'x', 'y', 'z'), minLength: 3, maxLength: 11 });
  fc.assert(fc.property(prefix, fc.constantFrom('™', '℀'), (word, symbol) => withMemory((items, projectId) => {
    const common = { projectId, kind: 'manual' as const, type: 'note' };
    const matching = items.create({ ...common, title: `${word}${symbol} launch` });
    items.create({ ...common, title: `${word} launch` });
    const ids = (q: string) => items.search(projectId, q).map(item => item.id);
    expect(ids(`${word} ${symbol} launch`)).toEqual([matching.id]);
    expect(ids(`${word}${symbol} launch`)).toEqual([matching.id]);
  })));
});

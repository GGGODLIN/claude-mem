import { expect, spyOn, test } from 'bun:test';
import fc from 'fast-check';
import type { CorpusStore } from '../../src/services/worker/knowledge/CorpusStore.js';
import type { CorpusFilter } from '../../src/services/worker/knowledge/types.js';
import type { ObservationSearchResult, StrategySearchResult } from '../../src/services/worker/search/types.js';
import { mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const previousDataDir = process.env.CLAUDE_MEM_DATA_DIR;
process.env.CLAUDE_MEM_DATA_DIR = mkdtempSync(join(tmpdir(), 'claude-mem-property-'));
const [{ CorpusBuilder }, { SearchOrchestrator }, { SessionStore }, { SessionSearch }, { logger }, { SettingsDefaultsManager }] = await Promise.all([
  import('../../src/services/worker/knowledge/CorpusBuilder.js'),
  import('../../src/services/worker/search/SearchOrchestrator.js'),
  import('../../src/services/sqlite/SessionStore.js'),
  import('../../src/services/sqlite/SessionSearch.js'),
  import('../../src/utils/logger.js'),
  import('../../src/shared/SettingsDefaultsManager.js'),
]).finally(() => {
  if (previousDataDir === undefined) delete process.env.CLAUDE_MEM_DATA_DIR;
  else process.env.CLAUDE_MEM_DATA_DIR = previousDataDir;
});

const project = 'synthetic-project';
const captureEpoch = 1_700_000_000_000;
const handle = fc.string({ unit: fc.constantFrom('a', 'b', 'c', '漢', '_', '-', ' '), minLength: 1, maxLength: 9 });

async function withCorpus(run: (builder: InstanceType<typeof CorpusBuilder>, store: InstanceType<typeof SessionStore>) => Promise<void>): Promise<void> {
  const spies = (['debug', 'info', 'warn', 'error'] as const).map(level => spyOn(logger, level).mockImplementation(() => {}));
  const settings = spyOn(SettingsDefaultsManager, 'loadFromFile').mockImplementation(() => SettingsDefaultsManager.getAllDefaults());
  try {
    const store = new SessionStore(':memory:', { syncOpsEnabled: false });
    try {
      const search = new SearchOrchestrator(new SessionSearch(store.db), store, null);
      const output = { write() { throw new Error('An in-memory corpus build must not write a file'); } } as unknown as CorpusStore;
      await run(new CorpusBuilder(store, search, output), store);
    } finally {
      store.close();
    }
  } finally {
    for (const spy of spies) spy.mockRestore();
    settings.mockRestore();
  }
}

test('corpus-literal-filters: preserve path and concept punctuation through search and hydration', async () => {
  const query = fc.record({ left: handle, right: handle, selectedType: fc.constantFrom('discovery', 'bugfix', 'change') });
  await fc.assert(fc.asyncProperty(query, async ({ left, right, selectedType }) => withCorpus(async (builder, store) => {
    const sdk = store.createSDKSession('synthetic-host', project, 'synthetic prompt');
    store.ensureMemorySessionIdRegistered(sdk, 'synthetic-memory');
    const concept = `tag-${left},${right}-end`;
    const path = `src/path-${left},${right}-end.ts`;
    const insert = (title: string, type: string, concepts: string[], files: string[], epoch: number) => store.storeObservation('synthetic-memory', project, {
      type, title, subtitle: null, narrative: null, facts: [], concepts, files_read: files, files_modified: [],
    }, 1, 0, epoch).id;
    const exact = insert('Exact synthetic row', selectedType, [concept], [path], captureEpoch);
    insert('Tokens as two entries', selectedType, [`tag-${left}`, `${right}-end`], [`src/path-${left}`, `${right}-end.ts`], captureEpoch + 1);
    insert('Similar without punctuation', selectedType, [`tag-${left}${right}-end`], [`src/path-${left}${right}-end.ts`], captureEpoch + 2);
    insert('Excluded type', selectedType === 'change' ? 'bugfix' : 'change', [concept], [path], captureEpoch + 3);
    const common: CorpusFilter = { project, types: [selectedType] };
    for (const filter of [{ ...common, files: [path] }, { ...common, concepts: [concept] }, { ...common, files: [path], concepts: [concept] }]) {
      const corpus = await builder.build('literal', 'Synthetic corpus', filter, { writeFile: false });
      expect(corpus.observations.map(row => row.id)).toEqual([exact]);
      expect(corpus.stats.observation_count).toBe(1);
      expect(corpus.stats.type_breakdown).toEqual({ [selectedType]: 1 });
    }
  })), { numRuns: 45 });
});

test('corpus-statistics: type counts and capture-time extrema match hydrated rows', async () => {
  const hyphenatedType = handle.map(s => `custom-${s}`);
  const observations = fc.array(fc.record({ type: fc.oneof(fc.constantFrom('discovery', 'bugfix', 'feature'), hyphenatedType), day: fc.nat(100) }), { minLength: 1, maxLength: 12 });
  await fc.assert(fc.asyncProperty(observations, async specs => withCorpus(async (builder, store) => {
    const sdk = store.createSDKSession('synthetic-host', project, 'synthetic prompt');
    store.ensureMemorySessionIdRegistered(sdk, 'synthetic-memory');
    for (const [i, spec] of specs.entries()) {
      store.storeObservation('synthetic-memory', project, {
        type: spec.type, title: `Synthetic observation ${i}`, subtitle: null, narrative: null,
        facts: [], concepts: [], files_read: [], files_modified: [],
      }, 1, 0, captureEpoch + spec.day * 1000 + i);
    }
    const corpus = await builder.build('stats', 'Synthetic corpus', { project }, { writeFile: false });
    const counts = new Map<string, number>();
    for (const { type } of specs) counts.set(type, (counts.get(type) ?? 0) + 1);
    const epochs = specs.map(({ day }, i) => captureEpoch + day * 1000 + i).sort((a, b) => a - b);
    expect(corpus.observations.map(row => row.created_at_epoch)).toEqual(epochs);
    expect(corpus.stats.observation_count).toBe(specs.length);
    expect(corpus.stats.type_breakdown).toEqual(Object.fromEntries(counts));
    expect(corpus.stats.date_range).toEqual({
      earliest: new Date(epochs[0]).toISOString(), latest: new Date(epochs.at(-1)!).toISOString(),
    });
  })), { numRuns: 45 });
});

test('search-request-blank: only blank text or an empty filter cannot qualify as a search', async () => {
  const whitespace = fc.string({ unit: fc.constantFrom(' ', '\t', '\r', '\n', ' '), minLength: 1, maxLength: 12 });
  const field = fc.constantFrom('query', 'project', 'obs_type', 'concepts', 'files');
  await fc.assert(fc.asyncProperty(whitespace, field, async (blank, key) => {
    const sqlite = {
      searchObservations(): ObservationSearchResult[] { return []; },
      searchSessions(): StrategySearchResult['results']['sessions'] { return []; },
      searchUserPrompts(): StrategySearchResult['results']['prompts'] { return []; },
    } as unknown as InstanceType<typeof SessionSearch>;
    const store = {} as InstanceType<typeof SessionStore>;
    const search = new SearchOrchestrator(sqlite, store, null);
    return expect(search.search({ [key]: blank })).rejects.toMatchObject({ statusCode: 400 });
  }));
});

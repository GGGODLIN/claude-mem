import { expect, it, spyOn } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SettingsDefaultsManager } from '../../src/shared/SettingsDefaultsManager.js';
import { ModeManager } from '../../src/services/domain/ModeManager.js';
import { SessionStore } from '../../src/services/sqlite/SessionStore.js';
import type { DatabaseManager } from '../../src/services/worker/DatabaseManager.js';
import { classifyOpenAICompatError, OpenAICompatProvider, resetRefusedHostModelsForTesting } from '../../src/services/worker/OpenAICompatProvider.js';
import { SessionManager } from '../../src/services/worker/SessionManager.js';
import { parseBgWriterState, reserveEcoHydrogenTail } from '../../src/services/worker/magpie-dispatch.js';
import { logger } from '../../src/utils/logger.js';

it('selects each registered recipe without pinning the quota target', () => {
  const state = JSON.stringify({
    mode: 'eco', profile: 'gpt', quota_target: 'fixture-account', qualified_tasks: {
      'claude-mem/observation': { model: 'fixture-writer', effort: 'high' },
      'claude-mem/summary': { model: 'fixture-summary', effort: 'low' },
      'claude-mem/field-compression': { model: 'fixture-condense' },
    },
  });
  expect(parseBgWriterState(state)).toEqual({ mode: 'eco', gptWriter: { model: 'fixture-writer', reasoningEffort: 'high' } });
  expect(parseBgWriterState(state, 'claude-mem/summary').gptWriter?.model).toBe('fixture-summary');
  expect(parseBgWriterState(state, 'claude-mem/field-compression').gptWriter?.model).toBe('fixture-condense');
  expect(parseBgWriterState(state, 'claude-mem/wrapup')).toEqual({ mode: 'eco' });
});

it('distinguishes a Magpie HTTP refusal from an error reported in a 200 reply', () => {
  const bodyText = JSON.stringify({ error: { status: 400, message: 'bad request' } });
  expect(classifyOpenAICompatError({ status: 400, bodyText, magpieDispatch: true }).paidSendOutcome).toBe('rejected');
  expect(classifyOpenAICompatError({ status: 200, bodyText, magpieDispatch: true }).paidSendOutcome).toBeUndefined();
});

it('enforces the foreground concurrency limit and the shared eco tail cap across concurrent requests', async () => {
  let foreground = 7;
  const server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => Response.json({
    active: Array.from({ length: foreground }, () => ({ agent: 'interactive', provider: 'google' })),
  }) });
  const previous = process.env.CLAUDE_MEM_MAGPIE_CONCURRENCY_URL;
  process.env.CLAUDE_MEM_MAGPIE_CONCURRENCY_URL = `http://127.0.0.1:${server.port}/v1/magpie/concurrency`;
  try {
    const sends: number[] = [];
    const signal = new AbortController().signal;
    const results = await Promise.all(Array.from({ length: 16 }, () => reserveEcoHydrogenTail(sends, signal)));
    expect(results.filter(Boolean)).toHaveLength(12);
    foreground = 8;
    expect(await reserveEcoHydrogenTail([], signal)).toBe(false);
  } finally {
    if (previous === undefined) delete process.env.CLAUDE_MEM_MAGPIE_CONCURRENCY_URL;
    else process.env.CLAUDE_MEM_MAGPIE_CONCURRENCY_URL = previous;
    server.stop(true);
  }
});

it('dispatches GPT observations, falls back after an HTTP refusal, and settles a locally dropped draft', async () => {
  const fixtureDir = mkdtempSync(join(tmpdir(), 'claude-mem-magpie-test-'));
  const modeFile = join(fixtureDir, 'bg-mode.json');
  writeFileSync(modeFile, JSON.stringify({ mode: 'quality', profile: 'gpt', quota_target: 'fixture-account',
    qualified_tasks: { 'claude-mem/observation': { model: 'fixture-gpt', effort: 'high' } } }));
  const previous = process.env.CLAUDE_MEM_BG_MODE_FILE;
  process.env.CLAUDE_MEM_BG_MODE_FILE = modeFile;
  const requests: Array<{ model: string; effort?: string; account: string | null }> = [];
  const drafts = [
    '<observation><type>decision</type><title>Compaction writes one immutable checkpoint per partition</title></observation>',
    '<observation><type>discovery</type><title>Working tree is clean</title></observation>',
  ];
  const server = Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch(request) {
    const body = await request.json() as { model: string; reasoning_effort?: string };
    requests.push({ model: body.model, effort: body.reasoning_effort, account: request.headers.get('X-Magpie-Account') });
    if (body.model === 'fixture-gpt') return Response.json({ error: { message: 'fixture model not found' } }, { status: 404 });
    return Response.json({
      model: 'fixture-upstream-writer',
      choices: [{ message: { role: 'assistant', content: drafts.shift() }, finish_reason: 'stop' }],
    });
  } });
  const settings = spyOn(SettingsDefaultsManager, 'loadFromFile').mockImplementation(() => ({
    ...SettingsDefaultsManager.getAllDefaults(),
    CLAUDE_MEM_PROVIDER: 'openai-compatible',
    CLAUDE_MEM_OPENAI_COMPAT_PRESET: 'custom',
    CLAUDE_MEM_OPENAI_COMPAT_BASE_URL: `http://127.0.0.1:${server.port}/v1`,
    CLAUDE_MEM_OPENAI_COMPAT_MODEL: 'mem-observer',
    CLAUDE_MEM_OPENAI_COMPAT_API_KEY: 'fixture-key',
    CLAUDE_MEM_OBSERVE_BARE_PROMPTS: 'false',
    CLAUDE_MEM_OBSERVER_ENABLED: 'true',
    CLAUDE_MEM_FOLDER_CLAUDEMD_ENABLED: 'false',
    CLAUDE_MEM_AUTO_UPDATE: 'false',
  }));
  const receipts = spyOn(logger, 'info');
  const store = new SessionStore(':memory:');
  const dbManager = {
    getSessionById: (id: number) => store.getSessionById(id),
    getSessionStore: () => store,
    getChromaSync: () => null,
    getCloudSync: () => null,
  } as unknown as DatabaseManager;
  const manager = new SessionManager(dbManager);
  const provider = new OpenAICompatProvider(dbManager, manager);
  try {
    ModeManager.getInstance().loadMode('code');
    for (const [index, command] of ['cp checkpoint.json checkpoint.saved.json', 'git status'].entries()) {
      const sid = store.createSDKSession(`magpie-fixture-${index}`, 'magpie-fixture', 'Record the result');
      const session = manager.initializeSession(sid, 'Record the result', 1);
      manager.queueObservation(sid, {
        tool_name: 'Bash', tool_input: { command }, tool_response: 'Synthetic result', prompt_number: 1,
      });
      try {
        await provider.startSession(session, { broadcastProcessingStatus() {
          if (manager.getTotalQueueDepth() === 0) session.abortController.abort();
        } });
      } finally {
        session.abortController.abort();
        manager.removeSessionImmediate(sid);
      }
    }
    expect(requests.map(request => request.model)).toEqual(['fixture-gpt', 'bg-mem-quality', 'bg-mem-quality']);
    expect(requests[0].effort).toBe('high');
    expect(requests.every(request => request.account === null)).toBe(true);
    expect(store.db.query('SELECT title, generated_by_model FROM observations').all()).toEqual([
      { title: 'Compaction writes one immutable checkpoint per partition', generated_by_model: 'fixture-upstream-writer' },
    ]);
    expect(receipts.mock.calls.some(([component, line]) => component === 'OBS_GATE' && line.includes('route=bg-mem-quality') && line.includes('gate_verdict=DROP'))).toBe(true);
    expect(manager.getTotalQueueDepth()).toBe(0);
  } finally {
    receipts.mockRestore();
    settings.mockRestore();
    resetRefusedHostModelsForTesting();
    store.close();
    server.stop(true);
    if (previous === undefined) delete process.env.CLAUDE_MEM_BG_MODE_FILE;
    else process.env.CLAUDE_MEM_BG_MODE_FILE = previous;
    rmSync(fixtureDir, { recursive: true, force: true });
  }
});
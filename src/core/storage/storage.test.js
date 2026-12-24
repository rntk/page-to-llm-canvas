import { describe, it, expect, beforeEach, vi } from 'vitest';
import {
  readRecord,
  readRecordView,
  readRecordSummaryTreeState,
  readRecordSummaryTreeStates,
  cancelRecordSummaryTree,
  writeRecord,
  updateRecord,
  appendProcessingLog,
  flushProcessingLog,
  listRecords,
  deleteRecord,
  deleteAll,
  findRecordByUrl,
  reconcileRecordStorage,
  putSourceSummaryUnit,
  putTopicSummaryCheckpoint,
  SOURCE_SUMMARY_UNIT_REVISION_MISMATCH,
  _resetUpdateQueues,
} from './storage.js';
import { INDEX_KEY, INDEX_REPAIR_THROTTLE_MS } from './recordIndex.js';
import { buildRecordSnippet } from './recordMeta.js';
import { disposeProcessingLogs } from './processingLog.js';
import { queuedUpdate, MUTATION_QUEUE_KEY } from './primitives.js';
import { makeCachedSourceSummarizer } from '../pipeline/sourceSummaryCache.js';
import {
  createChromeStorageFake as makeChromeMock,
  createStorageRecord as makeRecord,
} from '../../../test/fakes/chromeStorageFake.mjs';

/** Seeds a record into the mock store (via writeRecord) so tests start with known data. */
async function seedRecord(chromeMock, rec) {
  await writeRecord(rec);
}

/** Every storage key a test's mock was actually asked to read. */
function readKeys(chromeMock) {
  return chromeMock.storage.local.get.mock.calls.flatMap(([keys]) =>
    keys === null || keys === undefined ? [] : Array.isArray(keys) ? keys : [keys],
  );
}

// ---------------------------------------------------------------------------
// Setup: install chrome global before each test, reset queue state
// ---------------------------------------------------------------------------

beforeEach(() => {
  _resetUpdateQueues();
});

// ---------------------------------------------------------------------------
// chrome.runtime.lastError propagation
// ---------------------------------------------------------------------------

describe('chrome.runtime.lastError propagation', () => {
  it('getLocal rejects when chrome.runtime.lastError is set on get', async () => {
    vi.stubGlobal('chrome', makeChromeMock({ lastErrorOnGet: true }));
    await expect(readRecord('somekey')).rejects.toThrow('get failed');
  });

  it('setLocal rejects when chrome.runtime.lastError is set on set', async () => {
    const mock = makeChromeMock();
    vi.stubGlobal('chrome', mock);
    const rec = makeRecord('r1');
    await seedRecord(mock, rec);
    mock._state.lastErrorOnSet = true;
    await expect(updateRecord('r1', { status: 'splitting' })).rejects.toThrow('QuotaExceededError');
  });

  it('removeLocal rejects when chrome.runtime.lastError is set on remove', async () => {
    const mock = makeChromeMock({ lastErrorOnRemove: true });
    vi.stubGlobal('chrome', mock);
    const rec = makeRecord('r1');
    await seedRecord(mock, rec);
    await expect(deleteRecord('r1')).rejects.toThrow('remove failed');
  });

  it('writeRecord rejects when the set call fails', async () => {
    vi.stubGlobal('chrome', makeChromeMock({ lastErrorOnSet: true }));
    const rec = makeRecord('r1');
    await expect(writeRecord(rec)).rejects.toThrow('QuotaExceededError');
  });

  it('writeRecord rolls back the record when the index write fails', async () => {
    const mock = makeChromeMock({ failSetOnCall: 2 });
    vi.stubGlobal('chrome', mock);
    const rec = makeRecord('r1');

    await expect(writeRecord(rec)).rejects.toThrow('QuotaExceededError');
    expect(await readRecord('r1')).toBeNull();
    expect(await listRecords()).toHaveLength(0);
  });

  it('writeRecord restores the previous docs when the index write fails on an existing record', async () => {
    const mock = makeChromeMock();
    vi.stubGlobal('chrome', mock);
    const original = makeRecord('r1', {
      html: '<p>original</p>',
      text: 'original',
      topics: [{ name: 'Topic', sentences: [1] }],
      topic_summaries: { Topic: { runs: [{ sentences: [1], text: 'Original summary.' }] } },
    });
    await seedRecord(mock, original);

    // Seeding used two set calls (docs, then index). The replacement's doc
    // write is call 3 and its index write is call 4 — the one that fails here.
    mock._state.failSetOnCall = 4;

    await expect(
      writeRecord(makeRecord('r1', { html: '<p>replacement</p>', text: 'replacement' })),
    ).rejects.toThrow('QuotaExceededError');

    // Deleting is the right rollback only for a record this write created. An
    // import collision or a resubmission would otherwise lose the HTML, topics
    // and summaries the failed write was merely replacing.
    const restored = await readRecord('r1');
    expect(restored).not.toBeNull();
    expect(restored.html).toBe('<p>original</p>');
    expect(restored.text).toBe('original');
    expect(restored.topics).toEqual(original.topics);
    expect(restored.topic_summaries).toEqual(original.topic_summaries);
    expect(await listRecords()).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
// writeRecord — create-if-absent
// ---------------------------------------------------------------------------

describe('writeRecord onlyIfAbsent', () => {
  it('commits and reports true when the key is free', async () => {
    vi.stubGlobal('chrome', makeChromeMock());

    const committed = await writeRecord(makeRecord('r1', { html: '<p>first</p>' }), {
      onlyIfAbsent: true,
    });

    expect(committed).toBe(true);
    expect((await readRecord('r1')).html).toBe('<p>first</p>');
  });

  it('leaves an existing record untouched and reports false', async () => {
    const mock = makeChromeMock();
    vi.stubGlobal('chrome', mock);
    await seedRecord(mock, makeRecord('r1', { html: '<p>first</p>', pipelineRunId: 'run-1' }));

    const committed = await writeRecord(
      makeRecord('r1', { html: '<p>second</p>', pipelineRunId: 'run-2' }),
      { onlyIfAbsent: true },
    );

    expect(committed).toBe(false);
    const stored = await readRecord('r1');
    expect(stored.html).toBe('<p>first</p>');
    expect(stored.pipelineRunId).toBe('run-1');
  });

  it('lets exactly one of two concurrent creators commit', async () => {
    vi.stubGlobal('chrome', makeChromeMock());

    // Both calls are issued before either has looked at storage: the absence
    // check has to happen inside the key's mutation queue for one of them to
    // lose.
    const results = await Promise.all([
      writeRecord(makeRecord('r1', { html: '<p>a</p>', pipelineRunId: 'run-a' }), {
        onlyIfAbsent: true,
      }),
      writeRecord(makeRecord('r1', { html: '<p>b</p>', pipelineRunId: 'run-b' }), {
        onlyIfAbsent: true,
      }),
    ]);

    expect(results.filter(Boolean)).toHaveLength(1);
    const stored = await readRecord('r1');
    expect(stored.pipelineRunId).toBe('run-a');
    expect(stored.html).toBe('<p>a</p>');
    expect(await listRecords()).toHaveLength(1);
  });

  it('still writes unconditionally without the option', async () => {
    const mock = makeChromeMock();
    vi.stubGlobal('chrome', mock);
    await seedRecord(mock, makeRecord('r1', { html: '<p>first</p>' }));

    const committed = await writeRecord(makeRecord('r1', { html: '<p>second</p>' }));

    expect(committed).toBe(true);
    expect((await readRecord('r1')).html).toBe('<p>second</p>');
  });
});

// ---------------------------------------------------------------------------
// updateRecord — basic correctness
// ---------------------------------------------------------------------------

describe('updateRecord basic correctness', () => {
  it('merges patch fields into the stored record', async () => {
    const mock = makeChromeMock();
    vi.stubGlobal('chrome', mock);
    const rec = makeRecord('r1');
    await seedRecord(mock, rec);

    const result = await updateRecord('r1', { status: 'splitting' });
    expect(result.status).toBe('splitting');
    expect(result.key).toBe('r1');
  });

  it('returns null when the record does not exist', async () => {
    vi.stubGlobal('chrome', makeChromeMock());
    const result = await updateRecord('nonexistent', { status: 'splitting' });
    expect(result).toBeNull();
  });

  it('skips updates when the expected pipeline run id is stale', async () => {
    const mock = makeChromeMock();
    vi.stubGlobal('chrome', mock);
    await seedRecord(mock, makeRecord('r1', { pipelineRunId: 'run-current', status: 'pending' }));

    const result = await updateRecord(
      'r1',
      { status: 'done' },
      { expectedPipelineRunId: 'run-old' },
    );

    expect(result).toBeNull();
    expect((await readRecord('r1')).status).toBe('pending');
  });

  it('skips updates when the current status is outside expected statuses', async () => {
    const mock = makeChromeMock();
    vi.stubGlobal('chrome', mock);
    await seedRecord(mock, makeRecord('r1', { pipelineRunId: 'run-current', status: 'done' }));

    const result = await updateRecord(
      'r1',
      { status: 'cancelled' },
      {
        expectedPipelineRunId: 'run-current',
        expectedStatuses: ['pending', 'splitting', 'summarizing'],
      },
    );

    expect(result).toBeNull();
    expect((await readRecord('r1')).status).toBe('done');
  });

  it('updates updatedAt timestamp', async () => {
    const mock = makeChromeMock();
    vi.stubGlobal('chrome', mock);
    const rec = makeRecord('r1', { updatedAt: 1000 });
    await seedRecord(mock, rec);

    const before = Date.now();
    const result = await updateRecord('r1', { status: 'done' });
    const after = Date.now();

    expect(result.updatedAt).toBeGreaterThanOrEqual(before);
    expect(result.updatedAt).toBeLessThanOrEqual(after);
  });

  it('retries a failed terminal-state projection write from authoritative metadata', async () => {
    const mock = makeChromeMock();
    vi.stubGlobal('chrome', mock);
    await seedRecord(mock, makeRecord('r1', { status: 'summarizing' }));

    // Seed used two writes. The metadata update is call three and the first
    // index write is call four, so only the projection attempt fails.
    mock._state.failSetOnCall = 4;
    await updateRecord('r1', {
      status: 'needs_attention',
      error: { message: 'provider failed' },
    });

    expect((await readRecord('r1')).status).toBe('needs_attention');
    expect((await listRecords())[0]).toMatchObject({
      key: 'r1',
      status: 'needs_attention',
      error: { message: 'provider failed' },
    });
    expect(mock.storage.local._store.get(INDEX_KEY).meta.r1).toMatchObject({
      status: 'needs_attention',
      error: { message: 'provider failed' },
    });
  });

  it('lists terminal metadata accurately and retries repair while index writes remain unavailable', async () => {
    const mock = makeChromeMock();
    vi.stubGlobal('chrome', mock);
    await seedRecord(mock, makeRecord('r1', { status: 'summarizing' }));

    mock._state.failIndexSet = true;
    await updateRecord('r1', { status: 'done', error: null });

    // The in-memory mock returns stored objects by reference, unlike Chrome's
    // structured-clone storage API. Restore the stale persisted projection so
    // this test exercises the durable failure state rather than that mock-only
    // aliasing detail.
    const staleIndex = structuredClone(mock.storage.local._store.get(INDEX_KEY));
    staleIndex.meta.r1.status = 'summarizing';
    mock.storage.local._store.set(INDEX_KEY, staleIndex);

    const repairAttemptAt = Date.now();
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(repairAttemptAt);
    try {
      // Both the immediate retry and this list-triggered persistence retry fail,
      // but consumers must see the committed terminal metadata rather than the
      // stale summarizing cache.
      expect((await listRecords())[0]).toMatchObject({ key: 'r1', status: 'done' });
      expect(mock.storage.local._store.get(INDEX_KEY).meta.r1.status).toBe('summarizing');

      // Authoritative reads continue on every call, while the expensive repair
      // pass is suppressed until the throttle expires.
      mock._state.failIndexSet = false;
      expect((await listRecords())[0]).toMatchObject({ key: 'r1', status: 'done' });
      expect(mock.storage.local._store.get(INDEX_KEY).meta.r1.status).toBe('summarizing');

      nowSpy.mockReturnValue(repairAttemptAt + INDEX_REPAIR_THROTTLE_MS);
      await listRecords();
      expect(mock.storage.local._store.get(INDEX_KEY).meta.r1.status).toBe('done');
    } finally {
      nowSpy.mockRestore();
    }
  });

  // updateRecord splits a record across a meta doc and one doc per payload
  // schema, then reassembles them. Assert the resolved value carries fields from
  // every doc: a payload written but dropped from the return would leave callers
  // acting on a record that disagrees with storage.
  it('returns meta plus every touched payload doc, merged', async () => {
    const mock = makeChromeMock();
    vi.stubGlobal('chrome', mock);
    await seedRecord(mock, makeRecord('r1'));

    const result = await updateRecord('r1', {
      status: 'done',
      sentences: ['one', 'two'],
      topic_summaries: { Topic: { runs: [{ sentences: [1], text: 'Summary.' }] } },
    });

    // meta doc
    expect(result.status).toBe('done');
    expect(result.key).toBe('r1');
    // content doc
    expect(result.sentences).toEqual(['one', 'two']);
    // summaries doc
    expect(result.topic_summaries).toEqual({
      Topic: { runs: [{ sentences: [1], text: 'Summary.' }] },
    });
    expect((await readRecord('r1')).topic_summaries).toEqual(result.topic_summaries);
  });

  it('leaves untouched payload docs out of the return without dropping them from storage', async () => {
    const mock = makeChromeMock();
    vi.stubGlobal('chrome', mock);
    await seedRecord(mock, makeRecord('r1', { text: 'original text' }));

    const result = await updateRecord('r1', {
      topic_summaries: { Topic: { runs: [] } },
    });

    expect(result.topic_summaries).toEqual({ Topic: { runs: [] } });
    expect(result.text).toBeUndefined();
    expect((await readRecord('r1')).text).toBe('original text');
  });
});

// ---------------------------------------------------------------------------
// normalized record documents — hot-path isolation
// ---------------------------------------------------------------------------

describe('normalized record storage', () => {
  it('writeRecord separates final output and individual work entries', async () => {
    const mock = makeChromeMock();
    vi.stubGlobal('chrome', mock);
    await writeRecord(
      makeRecord('r1', {
        contentRevision: 'rev-1',
        html: '<p>hi</p>',
        capturedText: 'hi',
        captureVersion: 2,
        text: 'hi',
        source_summary_units: {
          unit1: {
            unitId: 'unit1',
            contentRevision: 'rev-1',
            status: 'done',
            result: 'cached merge',
          },
        },
      }),
    );

    const store = mock.storage.local._store;
    expect(store.has('pagetollm:rec:r1:meta')).toBe(true);
    expect(store.has('pagetollm:rec:r1:content')).toBe(true);
    expect(store.has('pagetollm:rec:r1:summary-output')).toBe(true);
    expect(store.has('pagetollm:rec:r1:diagnostics')).toBe(false);
    expect(store.has('pagetollm:rec:r1:topic-range-work')).toBe(false);
    expect(store.get('pagetollm:rec:r1:content').html).toBe('<p>hi</p>');
    expect(store.get('pagetollm:rec:r1:content').capturedText).toBe('hi');
    expect(store.get('pagetollm:rec:r1:meta').capturedText).toBeUndefined();
    expect(store.get('pagetollm:rec:r1:meta').captureVersion).toBe(2);
    expect(store.get('pagetollm:rec:r1:summary-unit:unit1')).toMatchObject({
      unitId: 'unit1',
      result: 'cached merge',
    });

    // readRecord reassembles the full logical record transparently.
    const rec = await readRecord('r1');
    expect(rec.status).toBe('pending');
    expect(rec.html).toBe('<p>hi</p>');
    expect(rec.capturedText).toBe('hi');
    expect(rec.source_summary_units).toEqual({
      unit1: {
        unitId: 'unit1',
        contentRevision: 'rev-1',
        status: 'done',
        result: 'cached merge',
      },
    });
  });

  it('source-unit updates do not clobber leaf checkpoints or final output', async () => {
    const mock = makeChromeMock();
    vi.stubGlobal('chrome', mock);
    await writeRecord(
      makeRecord('r1', {
        contentRevision: 'rev-1',
        topic_summaries: {
          Topic: { runs: [{ sentences: [1], text: 'existing summary' }], source_sentences: [1] },
        },
        topic_summary_index: {
          Topic: { level: 0, runs: [{ sentences: [1], text: 'existing summary' }] },
        },
      }),
    );

    await updateRecord('r1', {
      source_summary_units: {
        unit1: {
          unitId: 'unit1',
          contentRevision: 'rev-1',
          status: 'done',
          result: 'cached merge',
        },
      },
    });

    const stored = await readRecord('r1');
    expect(stored.topic_summaries).toEqual({
      Topic: { runs: [{ sentences: [1], text: 'existing summary' }], source_sentences: [1] },
    });
    expect(stored.topic_summary_index).toEqual({
      Topic: { level: 0, runs: [{ sentences: [1], text: 'existing summary' }] },
    });
    expect(stored.source_summary_units).toEqual({
      unit1: {
        unitId: 'unit1',
        contentRevision: 'rev-1',
        status: 'done',
        result: 'cached merge',
      },
    });
  });

  it('does not resurrect removed topic leaves when physical cleanup is interrupted', async () => {
    const mock = makeChromeMock();
    vi.stubGlobal('chrome', mock);
    await writeRecord(
      makeRecord('r1', {
        contentRevision: 'rev-1',
        topic_summaries: {
          Keep: { runs: [{ text: 'new' }] },
          Remove: { runs: [{ text: 'stale' }] },
        },
        source_summary_units: {
          keep: { unitId: 'keep', contentRevision: 'rev-1', result: 'new' },
          remove: { unitId: 'remove', contentRevision: 'rev-1', result: 'stale' },
        },
      }),
    );

    mock._state.lastErrorOnRemove = true;
    await expect(
      updateRecord('r1', {
        topic_summaries: { Keep: { runs: [{ text: 'new' }] } },
        source_summary_units: {
          keep: { unitId: 'keep', contentRevision: 'rev-1', result: 'new' },
        },
      }),
    ).rejects.toThrow('remove failed');

    expect(mock.storage.local._store.has('pagetollm:rec:r1:summary-leaf:Remove')).toBe(true);
    expect(mock.storage.local._store.has('pagetollm:rec:r1:summary-unit:remove')).toBe(true);
    const stored = await readRecord('r1');
    expect(stored.topic_summaries).toEqual({
      Keep: { runs: [{ text: 'new' }] },
    });
    expect(stored.source_summary_units).toEqual({
      keep: { unitId: 'keep', contentRevision: 'rev-1', result: 'new' },
    });
  });

  it('does not resurrect old leaves when writeRecord cleanup is interrupted', async () => {
    const mock = makeChromeMock();
    vi.stubGlobal('chrome', mock);
    await writeRecord(
      makeRecord('r1', { topic_summaries: { Old: { runs: [{ text: 'stale' }] } } }),
    );

    mock._state.lastErrorOnRemove = true;
    await expect(writeRecord(makeRecord('r1', { topic_summaries: {} }))).rejects.toThrow(
      'remove failed',
    );

    expect(mock.storage.local._store.has('pagetollm:rec:r1:summary-leaf:Old')).toBe(true);
    expect((await readRecord('r1')).topic_summaries).toEqual({});
  });

  it('removes orphaned work documents when recreating a missing record', async () => {
    const mock = makeChromeMock();
    vi.stubGlobal('chrome', mock);
    mock.storage.local._store.set('pagetollm:rec:r1:summary-leaf:Orphan', {
      topicPath: 'Orphan',
      contentRevision: 'old-content',
      collectionRevision: 'old-collection',
      summary: { runs: [{ text: 'orphan' }] },
    });

    await writeRecord(makeRecord('r1'));

    expect(mock.storage.local._store.has('pagetollm:rec:r1:summary-leaf:Orphan')).toBe(false);
  });

  it('a status/progress-only update on an already-written record never touches the content or summaries docs', async () => {
    const mock = makeChromeMock();
    vi.stubGlobal('chrome', mock);
    await writeRecord(makeRecord('r1', { html: '<p>hi</p>', text: 'hi' }));
    mock.storage.local.set.mockClear();
    mock.storage.local.get.mockClear();

    await updateRecord('r1', {
      status: 'summarizing',
      progress: { stage: 'x', done: 1, total: 2 },
    });

    const touchedKeys = mock.storage.local.set.mock.calls.flatMap(([items]) => Object.keys(items));
    expect(touchedKeys).not.toContain('pagetollm:rec:r1:content');
    expect(touchedKeys).not.toContain('pagetollm:rec:r1:summary-output');
    const readKeys = mock.storage.local.get.mock.calls.flatMap(([keys]) =>
      Array.isArray(keys) ? keys : [keys],
    );
    expect(readKeys).not.toContain('pagetollm:rec:r1:content');
    expect(readKeys).not.toContain('pagetollm:rec:r1:summary-output');
  });

  it('a processingLog flush on an already-written record never touches the content or summaries docs', async () => {
    const mock = makeChromeMock();
    vi.stubGlobal('chrome', mock);
    await writeRecord(makeRecord('r1', { html: '<p>hi</p>', text: 'hi' }));
    mock.storage.local.set.mockClear();
    mock.storage.local.get.mockClear();

    await appendProcessingLog('r1', 'some_stage', {});
    await flushProcessingLog('r1');

    const touchedKeys = mock.storage.local.set.mock.calls.flatMap(([items]) => Object.keys(items));
    expect(touchedKeys).not.toContain('pagetollm:rec:r1:content');
    expect(touchedKeys).not.toContain('pagetollm:rec:r1:summary-output');
    expect(touchedKeys).not.toContain('pagetollm:rec:r1:meta');
  });

  it('updates topic-range work without rewriting immutable content', async () => {
    const mock = makeChromeMock();
    vi.stubGlobal('chrome', mock);
    await writeRecord(makeRecord('r1', { html: '<p>large</p>', text: 'large' }));
    mock.storage.local.set.mockClear();

    await updateRecord('r1', {
      topic_range_chunks: { contentRevision: 'rev-1', sentenceCount: 1, chunks: [null] },
    });

    const touchedKeys = mock.storage.local.set.mock.calls.flatMap(([items]) => Object.keys(items));
    expect(touchedKeys).toContain('pagetollm:rec:r1:topic-range-work');
    expect(touchedKeys).not.toContain('pagetollm:rec:r1:content');
  });

  it('collects old summary work when content revision changes', async () => {
    const mock = makeChromeMock();
    vi.stubGlobal('chrome', mock);
    await writeRecord(
      makeRecord('r1', {
        contentRevision: 'old-content',
        topic_summaries: { Old: { runs: [{ sentences: [1], text: 'old' }] } },
        source_summary_units: {
          unit: { unitId: 'unit', contentRevision: 'old-content', result: 'old' },
        },
      }),
    );

    await updateRecord('r1', { html: '<p>new</p>' }, { bumpContentRevision: true });

    const keys = [...mock.storage.local._store.keys()];
    expect(keys.some((key) => key.includes(':summary-leaf:'))).toBe(false);
    expect(keys.some((key) => key.includes(':summary-unit:'))).toBe(false);
  });

  it('persists leaf and source-unit checkpoints as constant-sized writes', async () => {
    const mock = makeChromeMock();
    vi.stubGlobal('chrome', mock);
    await writeRecord(makeRecord('r1', { contentRevision: 'rev-1', pipelineRunId: 'run-1' }));
    mock.storage.local.set.mockClear();

    await putTopicSummaryCheckpoint(
      'r1',
      'A>B',
      { runs: [{ sentences: [1], text: 'leaf' }] },
      { expectedPipelineRunId: 'run-1' },
    );
    await putSourceSummaryUnit(
      'r1',
      { unitId: 'unit-1', contentRevision: 'rev-1', status: 'done', result: 'chunk' },
      { expectedPipelineRunId: 'run-1' },
    );

    const writes = mock.storage.local.set.mock.calls.map(([items]) => Object.keys(items));
    expect(writes).toEqual([
      ['pagetollm:rec:r1:summary-leaf:A%3EB'],
      ['pagetollm:rec:r1:summary-unit:unit-1'],
    ]);
    expect((await readRecord('r1')).topic_summaries['A>B'].runs[0].text).toBe('leaf');
    expect((await readRecord('r1')).source_summary_units['unit-1'].result).toBe('chunk');
  });

  it('distinguishes a source-unit revision race from a stale pipeline run', async () => {
    const mock = makeChromeMock();
    vi.stubGlobal('chrome', mock);
    await writeRecord(makeRecord('r1', { contentRevision: 'rev-current', pipelineRunId: 'run-1' }));

    await expect(
      putSourceSummaryUnit(
        'r1',
        { unitId: 'unit-1', contentRevision: 'rev-stale', status: 'done', result: 'paid' },
        { expectedPipelineRunId: 'run-1' },
      ),
    ).resolves.toBe(SOURCE_SUMMARY_UNIT_REVISION_MISMATCH);
    expect(mock.storage.local._store.has('pagetollm:rec:r1:summary-unit:unit-1')).toBe(false);
  });

  it('persists and reuses a real source-cache unit through record storage', async () => {
    const mock = makeChromeMock();
    vi.stubGlobal('chrome', mock);
    await writeRecord(makeRecord('r1', { contentRevision: 'rev-1', pipelineRunId: 'run-1' }));
    const source = 'word '.repeat(220).trim();
    const provider = vi.fn(async () => 'paid summary');
    const summarize = makeCachedSourceSummarizer({
      sentenceTexts: [source],
      limit: (work) => work(),
      callLLMWithRetry: provider,
      contentRevision: 'rev-1',
      inputFingerprint: 'settings-a',
      persistUnit: (unit) => putSourceSummaryUnit('r1', unit, { expectedPipelineRunId: 'run-1' }),
    });

    await expect(summarize([1], { path: 'Topic' })).resolves.toEqual({
      runs: [{ sentences: [1], text: 'paid summary' }],
    });
    const stored = await readRecord('r1');
    const reusedProvider = vi.fn();
    const resumed = makeCachedSourceSummarizer({
      sentenceTexts: [source],
      limit: (work) => work(),
      callLLMWithRetry: reusedProvider,
      contentRevision: 'rev-1',
      inputFingerprint: 'settings-a',
      priorUnits: stored.source_summary_units,
    });

    await expect(resumed([1], { path: 'Topic' })).resolves.toEqual({
      runs: [{ sentences: [1], text: 'paid summary' }],
    });
    expect(provider).toHaveBeenCalledOnce();
    expect(reusedProvider).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// Concurrent write atomicity — no field loss
// ---------------------------------------------------------------------------

describe('concurrent updateRecord writes do not lose data', () => {
  it('preserves all topic_summaries from parallel updates', async () => {
    const mock = makeChromeMock();
    vi.stubGlobal('chrome', mock);

    const rec = makeRecord('r1', { topic_summaries: {} });
    await seedRecord(mock, rec);

    // Simulate SUMMARY_CONCURRENCY=4 tasks all updating topic_summaries simultaneously.
    // Each task accumulates into the SAME shared object (mirrors orchestrator.js).
    const topic_summaries = {};
    const tasks = ['T1', 'T2', 'T3', 'T4'].map(async (name) => {
      topic_summaries[name] = {
        runs: [{ sentences: [], text: `summary of ${name}` }],
        source_sentences: [],
      };
      await updateRecord('r1', {
        topic_summaries: { ...topic_summaries },
        progress: {
          stage: 'summarizing_topics',
          done: Object.keys(topic_summaries).length,
          total: 4,
        },
      });
    });

    await Promise.all(tasks);

    const stored = await readRecord('r1');
    expect(Object.keys(stored.topic_summaries).sort()).toEqual(['T1', 'T2', 'T3', 'T4']);
    expect(stored.progress.done).toBe(4);
  });

  it('preserves source_summary_units when another concurrent update writes topic summaries', async () => {
    const mock = makeChromeMock();
    vi.stubGlobal('chrome', mock);

    const rec = makeRecord('r1', {
      contentRevision: 'rev-1',
      topic_summaries: {},
      source_summary_units: {},
    });
    await seedRecord(mock, rec);

    await Promise.all([
      updateRecord('r1', {
        source_summary_units: {
          unit1: {
            unitId: 'unit1',
            contentRevision: 'rev-1',
            status: 'done',
            result: 'cached merge',
          },
        },
      }),
      updateRecord('r1', {
        topic_summaries: {
          Topic: { runs: [{ sentences: [1], text: 'fresh summary' }], source_sentences: [1] },
        },
      }),
    ]);

    const stored = await readRecord('r1');
    expect(stored.source_summary_units).toEqual({
      unit1: {
        unitId: 'unit1',
        contentRevision: 'rev-1',
        status: 'done',
        result: 'cached merge',
      },
    });
    expect(stored.topic_summaries).toEqual({
      Topic: { runs: [{ sentences: [1], text: 'fresh summary' }], source_sentences: [1] },
    });
  });

  it('does not clobber a field updated by one task when another updates a different field', async () => {
    const mock = makeChromeMock();
    vi.stubGlobal('chrome', mock);

    const rec = makeRecord('r1');
    await seedRecord(mock, rec);

    // Two updates: one sets sentences, one sets status — should both survive.
    await Promise.all([
      updateRecord('r1', { sentences: ['hello', 'world'] }),
      updateRecord('r1', { status: 'splitting' }),
    ]);

    const stored = await readRecord('r1');
    expect(stored.sentences).toEqual(['hello', 'world']);
    expect(stored.status).toBe('splitting');
  });

  it('serializes many concurrent updates so the last one reflects all prior writes', async () => {
    const mock = makeChromeMock();
    vi.stubGlobal('chrome', mock);

    const rec = makeRecord('r1', { counter: 0 });
    await seedRecord(mock, rec);

    const N = 20;
    // Each update increments a counter, reading the previous value from storage.
    const updates = Array.from({ length: N }, (_, i) => updateRecord('r1', { [`field_${i}`]: i }));
    await Promise.all(updates);

    const stored = await readRecord('r1');
    for (let i = 0; i < N; i++) {
      expect(stored[`field_${i}`]).toBe(i);
    }
  });
});

// ---------------------------------------------------------------------------
// appendProcessingLog atomicity
// ---------------------------------------------------------------------------

describe('appendProcessingLog atomicity', () => {
  it('accumulates log entries from concurrent calls without dropping any', async () => {
    const mock = makeChromeMock();
    vi.stubGlobal('chrome', mock);

    const rec = makeRecord('r1');
    await seedRecord(mock, rec);

    const stages = ['stage_a', 'stage_b', 'stage_c', 'stage_d', 'stage_e'];
    await Promise.all(stages.map((stage) => appendProcessingLog('r1', stage, {})));

    const stored = await readRecord('r1');
    const storedStages = stored.processingLog.map((e) => e.stage).sort();
    expect(storedStages).toEqual(stages.sort());
  });

  it('does not erase existing log entries when updateRecord runs concurrently', async () => {
    const mock = makeChromeMock();
    vi.stubGlobal('chrome', mock);

    const rec = makeRecord('r1');
    await seedRecord(mock, rec);

    // Fire both concurrently: one appends a log, the other updates status.
    await Promise.all([
      appendProcessingLog('r1', 'pipeline_start', {}),
      updateRecord('r1', { status: 'splitting' }),
    ]);

    const stored = await readRecord('r1');
    expect(stored.status).toBe('splitting');
    expect(stored.processingLog.length).toBe(1);
    expect(stored.processingLog[0].stage).toBe('pipeline_start');
  });

  it('rejects (and logPipeline can catch) when storage set fails', async () => {
    const mock = makeChromeMock();
    vi.stubGlobal('chrome', mock);

    const rec = makeRecord('r1');
    await seedRecord(mock, rec);
    mock._state.lastErrorOnSet = true;

    await expect(appendProcessingLog('r1', 'any_stage', {})).rejects.toThrow('QuotaExceededError');
  });

  it('does not let a stale run entry ride along into a new run when a retry starts mid-buffer', async () => {
    const mock = makeChromeMock();
    vi.stubGlobal('chrome', mock);

    await seedRecord(mock, makeRecord('r1', { pipelineRunId: 'runA' }));

    // Run A logs a stage but never flushes before it's superseded by a retry.
    appendProcessingLog('r1', 'stage_from_runA', {}, { expectedPipelineRunId: 'runA' });

    // The retry/reprocess flow updates the record to a new run id...
    await updateRecord('r1', { pipelineRunId: 'runB', status: 'pending' });
    // ...then run B starts logging under the new id while the old buffer is
    // still pending. This must flush (and drop) run A's stale entry rather
    // than let it piggyback on run B's stale-run check.
    appendProcessingLog('r1', 'stage_from_runB', {}, { expectedPipelineRunId: 'runB' });
    // Forces run B's buffer to flush; per-key queue ordering guarantees the
    // stale run A flush (triggered above) has already settled by then.
    await flushProcessingLog('r1');

    const stored = await readRecord('r1');
    const stages = stored.processingLog.map((e) => e.stage);
    expect(stages).toEqual(['stage_from_runB']);
  });
});

describe('buffered processing-log lifecycle', () => {
  it('deleting a record discards its buffer so a recreated record cannot inherit it', async () => {
    const mock = makeChromeMock();
    vi.stubGlobal('chrome', mock);

    await seedRecord(mock, makeRecord('r1'));
    // Entry with no expectedPipelineRunId: nothing in the stale-run guard
    // would stop this from landing on the recreated record.
    const pending = appendProcessingLog('r1', 'stage_from_deleted_run', {});

    await deleteRecord('r1');
    await expect(pending).resolves.toBeNull();

    await seedRecord(mock, makeRecord('r1'));
    await flushProcessingLog('r1');

    expect((await readRecord('r1')).processingLog ?? []).toEqual([]);
  });

  it('cancels a flush already parked on the mutation queue', async () => {
    const mock = makeChromeMock();
    vi.stubGlobal('chrome', mock);

    await seedRecord(mock, makeRecord('r1'));
    const pending = appendProcessingLog('r1', 'stage_from_deleted_run', {});

    // Hold the mutation queue the way deleteRecord/deleteAll do, so the flush
    // below detaches its buffer and then parks — the window in which a delete
    // performs its disposal.
    let release;
    const gate = new Promise((resolve) => {
      release = resolve;
    });
    const holder = queuedUpdate(MUTATION_QUEUE_KEY, () => gate);
    const inFlight = flushProcessingLog('r1');

    disposeProcessingLogs('r1');
    release();
    await Promise.all([holder, inFlight]);
    await expect(pending).resolves.toBeNull();

    // The record still exists here: if the parked flush were not cancellable
    // it would have written its entries after the disposal.
    expect((await readRecord('r1')).processingLog ?? []).toEqual([]);
  });

  it('cancels a detached flush parked behind a real deleteRecord', async () => {
    const mock = makeChromeMock();
    vi.stubGlobal('chrome', mock);

    await seedRecord(mock, makeRecord('r1'));
    const pending = appendProcessingLog('r1', 'stage_from_deleted_run', {});

    let release;
    const gate = new Promise((resolve) => {
      release = resolve;
    });
    const holder = queuedUpdate(MUTATION_QUEUE_KEY, () => gate);
    const deleting = deleteRecord('r1');
    const inFlight = flushProcessingLog('r1');

    release();
    await Promise.all([holder, deleting, inFlight, pending]);

    expect(await readRecord('r1')).toBeNull();
  });

  it('cancels every detached buffer for a key when deleteRecord wins the queue', async () => {
    const mock = makeChromeMock();
    vi.stubGlobal('chrome', mock);

    await seedRecord(mock, makeRecord('r1', { pipelineRunId: 'runA' }));
    const pendingA = appendProcessingLog(
      'r1',
      'stage_from_runA',
      {},
      { expectedPipelineRunId: 'runA' },
    );

    let release;
    const gate = new Promise((resolve) => {
      release = resolve;
    });
    const holder = queuedUpdate(MUTATION_QUEUE_KEY, () => gate);
    const deleting = deleteRecord('r1');

    // Switching run ids detaches run A. Explicitly flushing run B then leaves
    // both buffers parked behind the real delete on the mutation queue.
    const pendingB = appendProcessingLog(
      'r1',
      'stage_from_runB',
      {},
      { expectedPipelineRunId: 'runB' },
    );
    const flushB = flushProcessingLog('r1');

    release();
    await Promise.all([holder, deleting, flushB, pendingA, pendingB]);

    expect(await readRecord('r1')).toBeNull();
  });

  it('keeps buffered entries when the delete itself fails', async () => {
    const mock = makeChromeMock({ lastErrorOnRemove: true });
    vi.stubGlobal('chrome', mock);

    await seedRecord(mock, makeRecord('r1'));
    appendProcessingLog('r1', 'stage_survives_failed_delete', {});

    await expect(deleteRecord('r1')).rejects.toThrow('remove failed');
    await flushProcessingLog('r1');

    expect((await readRecord('r1')).processingLog.map((e) => e.stage)).toEqual([
      'stage_survives_failed_delete',
    ]);
  });

  it('clearing all data discards buffers instead of re-creating a meta document', async () => {
    const mock = makeChromeMock();
    vi.stubGlobal('chrome', mock);

    await seedRecord(mock, makeRecord('r1'));
    const pending = appendProcessingLog('r1', 'stage_before_wipe', {});

    await deleteAll();
    await expect(pending).resolves.toBeNull();
    await flushProcessingLog('r1');

    expect(await readRecord('r1')).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// listRecords / deleteRecord / deleteAll
// ---------------------------------------------------------------------------

describe('listRecords', () => {
  it('returns lightweight summaries of all indexed records', async () => {
    const mock = makeChromeMock();
    vi.stubGlobal('chrome', mock);

    const a = makeRecord('a');
    const b = makeRecord('b', { status: 'done' });
    await seedRecord(mock, a);
    await seedRecord(mock, b);

    const items = await listRecords();
    expect(items.length).toBe(2);
    const keys = items.map((i) => i.key).sort();
    expect(keys).toEqual(['a', 'b']);
    // Should only expose the summary fields.
    for (const item of items) {
      expect(item).not.toHaveProperty('html');
      expect(item).toHaveProperty('key');
      expect(item).toHaveProperty('status');
      expect(item).toHaveProperty('snippet');
    }
  });

  it('exposes summary outcome flags and keeps them in sync on update', async () => {
    const mock = makeChromeMock();
    vi.stubGlobal('chrome', mock);

    await seedRecord(
      mock,
      makeRecord('r1', { summariesDisabled: true, summariesIncomplete: false }),
    );
    let [item] = await listRecords();
    expect(item.summariesDisabled).toBe(true);
    expect(item.summariesIncomplete).toBe(false);

    // Mirrors the pipeline finalize patch after summaries are generated.
    await updateRecord('r1', {
      status: 'done',
      summariesDisabled: false,
      summariesIncomplete: true,
    });
    [item] = await listRecords();
    expect(item.summariesDisabled).toBe(false);
    expect(item.summariesIncomplete).toBe(true);
  });

  it('includes a normalized bounded text snippet', async () => {
    const mock = makeChromeMock();
    vi.stubGlobal('chrome', mock);

    const longText = `  ${'word '.repeat(140)}  `;
    await seedRecord(mock, makeRecord('r1', { text: `First line\n\n${longText}` }));

    const [item] = await listRecords();
    expect(item.snippet).toMatch(/^First line word word/);
    expect(item.snippet.length).toBeLessThanOrEqual(503);
    expect(item.snippet.endsWith('...')).toBe(true);
  });
});

describe('buildRecordSnippet', () => {
  it('normalizes whitespace and returns an empty string for missing text', () => {
    expect(buildRecordSnippet({ text: '  Alpha\nBeta\tGamma  ' })).toBe('Alpha Beta Gamma');
    expect(buildRecordSnippet({})).toBe('');
  });
});

describe('deleteRecord', () => {
  it('removes the record from storage and the index', async () => {
    const mock = makeChromeMock();
    vi.stubGlobal('chrome', mock);

    const rec = makeRecord('r1');
    await seedRecord(mock, rec);
    mock.storage.local.get.mockClear();

    await deleteRecord('r1');

    const loadedKeyLists = mock.storage.local.get.mock.calls
      .map(([keys]) => keys)
      .filter(Array.isArray);
    expect(loadedKeyLists.flat()).not.toContain('pagetollm:rec:r1:content');

    const stored = await readRecord('r1');
    expect(stored).toBeNull();

    const items = await listRecords();
    expect(items.find((i) => i.key === 'r1')).toBeUndefined();
  });

  it('restores the index when record removal fails', async () => {
    const mock = makeChromeMock({ lastErrorOnRemove: true });
    vi.stubGlobal('chrome', mock);
    await seedRecord(mock, makeRecord('r1'));

    await expect(deleteRecord('r1')).rejects.toThrow('remove failed');

    const items = await listRecords();
    expect(items.map((i) => i.key)).toEqual(['r1']);
  });

  it('does not delete records whose imported keys extend the deleted key', async () => {
    const mock = makeChromeMock();
    vi.stubGlobal('chrome', mock);
    await writeRecord(
      makeRecord('a', {
        topic_summaries: { Root: { runs: [{ text: 'short key' }] } },
      }),
    );
    await writeRecord(
      makeRecord('a:b', {
        topic_summaries: { Root: { runs: [{ text: 'colon key' }] } },
      }),
    );
    await writeRecord(
      makeRecord('a:summary-leaf:x', {
        topic_summaries: { Root: { runs: [{ text: 'marker key' }] } },
      }),
    );

    await deleteRecord('a');

    expect(await readRecord('a')).toBeNull();
    expect(await readRecord('a:b')).toMatchObject({
      key: 'a:b',
      topic_summaries: { Root: { runs: [{ text: 'colon key' }] } },
    });
    expect(await readRecord('a:summary-leaf:x')).toMatchObject({
      key: 'a:summary-leaf:x',
      topic_summaries: { Root: { runs: [{ text: 'marker key' }] } },
    });
    expect((await listRecords()).map((record) => record.key)).toEqual(['a:summary-leaf:x', 'a:b']);
  });
});

describe('deleteAll', () => {
  it('wipes all records and the index', async () => {
    const mock = makeChromeMock();
    vi.stubGlobal('chrome', mock);

    await seedRecord(mock, makeRecord('r1'));
    await seedRecord(mock, makeRecord('r2'));

    await deleteAll();

    const items = await listRecords();
    expect(items).toHaveLength(0);
    expect(await readRecord('r1')).toBeNull();
    expect(await readRecord('r2')).toBeNull();
  });

  it('wipes unindexed page documents', async () => {
    const mock = makeChromeMock();
    vi.stubGlobal('chrome', mock);
    mock.storage.local._store.set('pagetollm:rec:orphan:content', { text: 'hidden' });

    await deleteAll();

    expect(mock.storage.local._store.has('pagetollm:rec:orphan:content')).toBe(false);
  });

  it('is ordered after an in-flight writeRecord and leaves storage empty', async () => {
    const mock = makeChromeMock({ setDelay: 5 });
    vi.stubGlobal('chrome', mock);

    await Promise.all([writeRecord(makeRecord('r1')), deleteAll()]);

    expect(await listRecords()).toHaveLength(0);
    expect(await readRecord('r1')).toBeNull();
  });

  it('prevents an in-flight updateRecord from rewriting a wiped record', async () => {
    const mock = makeChromeMock({ setDelay: 5 });
    vi.stubGlobal('chrome', mock);
    await seedRecord(mock, makeRecord('r1'));

    await Promise.all([updateRecord('r1', { status: 'done' }), deleteAll()]);

    expect(await listRecords()).toHaveLength(0);
    expect(await readRecord('r1')).toBeNull();
  });
});

describe('storage schema boundary', () => {
  it('removes records outside the current schema without migrating them', async () => {
    const mock = makeChromeMock();
    vi.stubGlobal('chrome', mock);
    mock.storage.local._store.set('pagetollm:rec:old:meta', {
      key: 'old',
      status: 'done',
    });
    mock.storage.local._store.set('pagetollm:rec:old:content', {
      html: '<p>old</p>',
    });
    mock.storage.local._store.set('pagetollm:rec:old:summaries', {
      topic_summaries: { Old: { text: 'old' } },
    });
    mock.storage.local._store.set(INDEX_KEY, { keys: ['old'], meta: { old: {} } });

    expect(await readRecord('old')).toBeNull();
    await expect(reconcileRecordStorage()).resolves.toMatchObject({
      recordCount: 0,
      recoveredCount: 0,
      removedKeys: 3,
    });
    expect([...mock.storage.local._store.keys()]).not.toEqual(
      expect.arrayContaining([
        'pagetollm:rec:old:meta',
        'pagetollm:rec:old:content',
        'pagetollm:rec:old:summaries',
      ]),
    );
  });

  it('quarantines records from a newer schema instead of removing them', async () => {
    const mock = makeChromeMock();
    vi.stubGlobal('chrome', mock);
    await writeRecord(makeRecord('current'));
    const futureDocs = {
      'pagetollm:rec:future:meta': { key: 'future', status: 'done', storageSchemaVersion: 3 },
      'pagetollm:rec:future:content': { html: '<p>future</p>' },
      'pagetollm:rec:future:summary-leaf:Root': { contentRevision: 'unknown' },
      'pagetollm:rec:future:some-new-doc': { anything: true },
      'pagetollm:rec:future:cache:meta': { anything: true },
    };
    for (const [storageKey, value] of Object.entries(futureDocs)) {
      mock.storage.local._store.set(storageKey, value);
    }

    await expect(reconcileRecordStorage()).resolves.toMatchObject({
      recordCount: 1,
      removedKeys: 0,
    });
    await reconcileRecordStorage();

    for (const [storageKey, value] of Object.entries(futureDocs)) {
      expect(mock.storage.local._store.get(storageKey)).toEqual(value);
    }
    expect(await readRecord('future')).toBeNull();
    expect((await listRecords()).map((record) => record.key)).toEqual(['current']);
  });

  it('refuses to overwrite a record from a newer schema', async () => {
    const mock = makeChromeMock();
    vi.stubGlobal('chrome', mock);
    const futureMeta = { key: 'future', status: 'done', storageSchemaVersion: 3 };
    mock.storage.local._store.set('pagetollm:rec:future:meta', futureMeta);

    await expect(writeRecord(makeRecord('future'))).rejects.toThrow(/newer storage schema/);
    expect(mock.storage.local._store.get('pagetollm:rec:future:meta')).toEqual(futureMeta);
  });
});

describe('record view reads', () => {
  it('loads metadata and static payload documents in one storage snapshot', async () => {
    const mock = makeChromeMock();
    vi.stubGlobal('chrome', mock);
    await writeRecord(makeRecord('snapshot'));
    _resetUpdateQueues();
    mock.storage.local.get.mockClear();

    await readRecord('snapshot');

    const [staticKeys] = mock.storage.local.get.mock.calls[0];
    expect(staticKeys).toEqual(
      expect.arrayContaining([
        'pagetollm:rec:snapshot:meta',
        'pagetollm:rec:snapshot:content',
        'pagetollm:rec:snapshot:summary-output',
        'pagetollm:rec:snapshot:topic-range-work',
        'pagetollm:rec:snapshot:diagnostics',
      ]),
    );
  });

  it('reads the UI projection without scanning variable checkpoint keys', async () => {
    const mock = makeChromeMock();
    vi.stubGlobal('chrome', mock);
    await writeRecord(
      makeRecord('view', {
        topic_summaries: { HiddenWork: { runs: [{ text: 'checkpoint' }] } },
      }),
    );
    _resetUpdateQueues();
    mock.storage.local.getKeys.mockClear();

    const result = await readRecordView('view');

    expect(result.html).toBe('<p>hello</p>');
    expect(result.topic_summaries).toBeUndefined();
    expect(result.topic_range_chunks).toBeUndefined();
    expect(mock.storage.local.getKeys).not.toHaveBeenCalled();
  });

  it('retries a full read when a summary replacement lands between its two reads', async () => {
    const mock = makeChromeMock();
    vi.stubGlobal('chrome', mock);
    await writeRecord(
      makeRecord('raced', { topic_summaries: { Old: { runs: [{ text: 'old' }] } } }),
    );
    _resetUpdateQueues();

    const scanKeys = mock.storage.local.getKeys.getMockImplementation();
    let replaced = false;
    mock.storage.local.getKeys.mockImplementation(async (...args) => {
      if (!replaced) {
        replaced = true;
        await writeRecord(
          makeRecord('raced', { topic_summaries: { New: { runs: [{ text: 'new' }] } } }),
          { bumpContentRevision: true },
        );
      }
      return scanKeys(...args);
    });

    const record = await readRecord('raced');

    expect(Object.keys(record.topic_summaries)).toEqual(['New']);
  });

  it('fails a full read when summary generations never stabilize', async () => {
    const mock = makeChromeMock();
    vi.stubGlobal('chrome', mock);
    await writeRecord(makeRecord('unstable'));
    const metaKey = 'pagetollm:rec:unstable:meta';
    const read = mock.storage.local.get.getMockImplementation();
    let revision = 0;
    mock.storage.local.get.mockImplementation((keys, callback) => {
      if (Array.isArray(keys) && keys.length === 1 && keys[0] === metaKey) {
        mock.storage.local._store.set(metaKey, {
          ...mock.storage.local._store.get(metaKey),
          topicSummariesRevision: `moving-${revision++}`,
        });
      }
      return read(keys, callback);
    });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    await expect(readRecord('unstable')).rejects.toThrow('summary generations kept changing');
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('summary generations kept changing'));
  });

  it('re-scans work keys on each full read instead of retaining a realm-wide mirror', async () => {
    const mock = makeChromeMock();
    vi.stubGlobal('chrome', mock);
    await writeRecord(makeRecord('cached'));
    _resetUpdateQueues();
    mock.storage.local.getKeys.mockClear();

    await readRecord('cached');
    await readRecord('cached');

    expect(mock.storage.local.getKeys).toHaveBeenCalledTimes(2);
  });
});

describe('reconcileRecordStorage', () => {
  it('keeps current leaf checkpoints during the startup scan', async () => {
    const mock = makeChromeMock();
    vi.stubGlobal('chrome', mock);
    await seedRecord(
      mock,
      makeRecord('lean-scan', {
        topic_summaries: { Topic: { runs: [{ sentences: [1], text: 'checkpoint' }] } },
      }),
    );
    await reconcileRecordStorage();

    expect(mock.storage.local._store.has('pagetollm:rec:lean-scan:summary-leaf:Topic')).toBe(true);
  });

  it('removes work documents from superseded generations', async () => {
    const mock = makeChromeMock();
    vi.stubGlobal('chrome', mock);
    await seedRecord(mock, makeRecord('stale-work'));
    mock.storage.local._store.set('pagetollm:rec:stale-work:summary-leaf:Old', {
      topicPath: 'Old',
      contentRevision: 'superseded',
      collectionRevision: 'superseded',
      summary: { runs: [{ text: 'old' }] },
    });

    const result = await reconcileRecordStorage();

    expect(result.removedKeys).toBe(1);
    expect(mock.storage.local._store.has('pagetollm:rec:stale-work:summary-leaf:Old')).toBe(false);
  });

  it('recovers unindexed records and removes owned corruption and unknown documents', async () => {
    const mock = makeChromeMock();
    vi.stubGlobal('chrome', mock);
    const record = makeRecord('recovered', { status: 'done', text: 'Recovered page text' });
    await seedRecord(mock, record);
    delete mock.storage.local._store.get(INDEX_KEY).meta.recovered.summariesDisabled;
    delete mock.storage.local._store.get(INDEX_KEY).meta.recovered.summariesIncomplete;

    mock.storage.local._store.set(INDEX_KEY, { keys: ['ghost'], meta: { ghost: {} } });
    mock.storage.local._store.set('pagetollm:rec:ownerless:content', { text: 'orphan' });
    mock.storage.local._store.set('pagetollm:rec:ownerless:summaries', {
      topic_summaries: { Hidden: { text: 'orphan' } },
    });
    mock.storage.local._store.set('pagetollm:rec:corrupt:meta', 'not a record');
    mock.storage.local._store.set('pagetollm:rec:corrupt:content', { html: '<p>private</p>' });
    mock.storage.local._store.set('pagetollm:rec:recovered:extension-field', { keep: true });

    const result = await reconcileRecordStorage();

    expect(result).toMatchObject({ recordCount: 1, recoveredCount: 1, removedKeys: 5 });
    expect((await listRecords()).map((item) => item.key)).toEqual(['recovered']);
    expect((await listRecords())[0].snippet).toBe('Recovered page text');
    expect((await listRecords())[0].summariesDisabled).toBe(false);
    expect((await listRecords())[0].summariesIncomplete).toBe(false);
    expect(mock.storage.local._store.has('pagetollm:rec:ownerless:content')).toBe(false);
    expect(mock.storage.local._store.has('pagetollm:rec:ownerless:summaries')).toBe(false);
    expect(mock.storage.local._store.has('pagetollm:rec:corrupt:meta')).toBe(false);
    expect(mock.storage.local._store.has('pagetollm:rec:corrupt:content')).toBe(false);
    expect(mock.storage.local._store.has('pagetollm:rec:recovered:extension-field')).toBe(false);
  });

  it('leaves content documents unread when the cached snippet is current', async () => {
    const mock = makeChromeMock();
    vi.stubGlobal('chrome', mock);
    await seedRecord(mock, makeRecord('cached-snippet', { text: 'Cached page text' }));
    _resetUpdateQueues();
    mock.storage.local.get.mockClear();

    const result = await reconcileRecordStorage();

    expect(readKeys(mock)).not.toContain('pagetollm:rec:cached-snippet:content');
    expect(result).toMatchObject({ recordCount: 1, removedKeys: 0 });
    expect((await listRecords())[0].snippet).toBe('Cached page text');
  });

  it('re-reads content when the cached snippet is from a superseded generation', async () => {
    const mock = makeChromeMock();
    vi.stubGlobal('chrome', mock);
    await seedRecord(mock, makeRecord('stale-snippet', { text: 'Fresh page text' }));
    // Stands in for an index write that was lost after the content document
    // had already been replaced.
    const index = mock.storage.local._store.get(INDEX_KEY);
    index.meta['stale-snippet'].snippet = 'outdated';
    index.meta['stale-snippet'].snippetRevision = 'superseded';
    _resetUpdateQueues();
    mock.storage.local.get.mockClear();

    await reconcileRecordStorage();

    expect(readKeys(mock)).toContain('pagetollm:rec:stale-snippet:content');
    expect((await listRecords())[0].snippet).toBe('Fresh page text');
  });

  it('recovers the snippet when a same-revision text write loses its index update', async () => {
    const mock = makeChromeMock();
    vi.stubGlobal('chrome', mock);
    await seedRecord(mock, makeRecord('lost-index-write', { text: 'original text' }));
    const before = mock.storage.local._store.get('pagetollm:rec:lost-index-write:meta');

    // The pipeline's text normalization writes text without bumping
    // contentRevision; here the projection write that follows it never lands.
    mock._state.failIndexSet = true;
    await updateRecord('lost-index-write', { text: 'replacement text' });
    mock._state.failIndexSet = false;

    const after = mock.storage.local._store.get('pagetollm:rec:lost-index-write:meta');
    expect(after.contentRevision).toBe(before.contentRevision);
    expect(after.textRevision).not.toBe(before.textRevision);

    // The fake stores objects by reference, so the rejected index write above
    // still mutated the cached projection in place. Restore what a terminated
    // worker durably leaves behind: new text committed, projection untouched.
    const projection = mock.storage.local._store.get(INDEX_KEY).meta['lost-index-write'];
    projection.snippet = 'original text';
    projection.snippetRevision = before.textRevision;

    await reconcileRecordStorage();

    expect((await listRecords())[0].snippet).toBe('replacement text');
  });

  it('backfills a text marker for records stored before it existed', async () => {
    const mock = makeChromeMock();
    vi.stubGlobal('chrome', mock);
    await seedRecord(mock, makeRecord('legacy', { text: 'legacy text' }));
    const metaKey = 'pagetollm:rec:legacy:meta';
    delete mock.storage.local._store.get(metaKey).textRevision;
    delete mock.storage.local._store.get(INDEX_KEY).meta.legacy.snippetRevision;
    _resetUpdateQueues();

    await reconcileRecordStorage();
    expect(typeof mock.storage.local._store.get(metaKey).textRevision).toBe('string');

    mock.storage.local.get.mockClear();
    await reconcileRecordStorage();

    expect(readKeys(mock)).not.toContain('pagetollm:rec:legacy:content');
    expect((await listRecords())[0].snippet).toBe('legacy text');
  });

  it('reads stored documents in bounded batches instead of one corpus-wide get', async () => {
    const mock = makeChromeMock();
    vi.stubGlobal('chrome', mock);
    for (let i = 0; i < 24; i += 1) {
      await seedRecord(
        mock,
        makeRecord(`batched-${i}`, {
          text: `page ${i}`,
          topic_summaries: { Topic: { runs: [{ sentences: [1], text: 'checkpoint' }] } },
        }),
      );
    }
    // No cached projection, so every content document has to be read.
    mock.storage.local._store.set(INDEX_KEY, { keys: [], meta: {} });
    _resetUpdateQueues();
    mock.storage.local.get.mockClear();

    await reconcileRecordStorage();

    const batches = mock.storage.local.get.mock.calls.map(([keys]) =>
      Array.isArray(keys) ? keys : [keys],
    );
    expect(batches.every((keys) => keys.length <= 50)).toBe(true);
    const contentBatches = batches.filter((keys) => keys.some((key) => key.endsWith(':content')));
    expect(contentBatches.length).toBeGreaterThan(1);
    expect(contentBatches.every((keys) => keys.length <= 10)).toBe(true);
    expect((await listRecords()).length).toBe(24);
  });
});

// ---------------------------------------------------------------------------
// Queue memory-leak pruning
// ---------------------------------------------------------------------------

describe('_updateQueues pruning', () => {
  it('removes the Map entry after a queued update settles', async () => {
    // The private Map is not importable, so verify indirectly: after queued work
    // for a key resolves, a later write must still enqueue and complete (the
    // queue entry was rebuilt rather than pointing at a stale chain).
    const mock = makeChromeMock();
    vi.stubGlobal('chrome', mock);

    const rec = makeRecord('prune1');
    await seedRecord(mock, rec);

    await updateRecord('prune1', { status: 'splitting' });

    // After settling, another update should execute and see the previous result.
    const result = await updateRecord('prune1', { status: 'done' });
    expect(result.status).toBe('done');

    const stored = await readRecord('prune1');
    expect(stored.status).toBe('done');
  });
});

// ---------------------------------------------------------------------------
// INDEX_KEY serialization
// ---------------------------------------------------------------------------

describe('concurrent writeRecord / deleteRecord do not lose index entries', () => {
  it('does not mix fields when different records are updated concurrently', async () => {
    const mock = makeChromeMock();
    vi.stubGlobal('chrome', mock);

    await seedRecord(mock, makeRecord('page-a', { html: '<p>A</p>', sourceUrl: 'https://a.test' }));
    await seedRecord(mock, makeRecord('page-b', { html: '<p>B</p>', sourceUrl: 'https://b.test' }));

    await Promise.all([
      updateRecord('page-a', {
        status: 'summarizing',
        topic_summaries: { 'Topic>A': { text: 'summary A' } },
      }),
      updateRecord('page-b', {
        status: 'splitting',
        topic_summaries: { 'Topic>B': { text: 'summary B' } },
      }),
    ]);

    const storedA = await readRecord('page-a');
    const storedB = await readRecord('page-b');
    expect(storedA.status).toBe('summarizing');
    expect(storedB.status).toBe('splitting');
    expect(storedA.topic_summaries).toEqual({ 'Topic>A': { text: 'summary A' } });
    expect(storedB.topic_summaries).toEqual({ 'Topic>B': { text: 'summary B' } });
    expect(storedA.sourceUrl).toBe('https://a.test');
    expect(storedB.sourceUrl).toBe('https://b.test');
  });

  it('preserves all keys after concurrent writeRecord calls', async () => {
    const mock = makeChromeMock();
    vi.stubGlobal('chrome', mock);

    const records = ['k1', 'k2', 'k3', 'k4'].map((k) => makeRecord(k));
    await Promise.all(records.map((r) => writeRecord(r)));

    const items = await listRecords();
    const keys = items.map((i) => i.key).sort();
    expect(keys).toEqual(['k1', 'k2', 'k3', 'k4']);
  });

  it('preserves remaining keys after concurrent deleteRecord calls', async () => {
    const mock = makeChromeMock();
    vi.stubGlobal('chrome', mock);

    const records = ['k1', 'k2', 'k3', 'k4'].map((k) => makeRecord(k));
    await Promise.all(records.map((r) => seedRecord(mock, r)));

    await Promise.all(['k2', 'k4'].map((k) => deleteRecord(k)));

    const items = await listRecords();
    const keys = items.map((i) => i.key).sort();
    expect(keys).toEqual(['k1', 'k3']);
  });

  it('writeRecord then immediate updateRecord sees the written record', async () => {
    const mock = makeChromeMock();
    vi.stubGlobal('chrome', mock);

    const rec = makeRecord('race1');
    await Promise.all([writeRecord(rec), updateRecord('race1', { status: 'splitting' })]);

    const stored = await readRecord('race1');
    // updateRecord runs after writeRecord (queued on same key), so status wins.
    expect(stored.status).toBe('splitting');
  });
});

describe('findRecordByUrl', () => {
  beforeEach(() => {
    vi.resetModules();
    _resetUpdateQueues();
  });

  it('returns null for falsy URLs and when no records exist', async () => {
    const mock = makeChromeMock();
    vi.stubGlobal('chrome', mock);

    expect(await findRecordByUrl('')).toBeNull();
    expect(await findRecordByUrl('https://example.com')).toBeNull();
  });

  it('returns the first record with a matching sourceUrl', async () => {
    const mock = makeChromeMock();
    vi.stubGlobal('chrome', mock);

    await seedRecord(mock, makeRecord('k1', { sourceUrl: 'https://example.com/a' }));
    await seedRecord(mock, makeRecord('k2', { sourceUrl: 'https://example.com/b' }));

    const found = await findRecordByUrl('https://example.com/b');
    expect(found).not.toBeNull();
    expect(found.key).toBe('k2');
  });

  it('matches the record built from the same selection on a shared URL', async () => {
    const mock = makeChromeMock();
    vi.stubGlobal('chrome', mock);

    const url = 'https://example.com/long-article';
    await seedRecord(mock, makeRecord('chapter1', { sourceUrl: url, selectors: ['#c1'] }));
    await seedRecord(mock, makeRecord('chapter2', { sourceUrl: url, selectors: ['#c2'] }));

    expect((await findRecordByUrl(url, { selectors: ['#c1'] })).key).toBe('chapter1');
    expect((await findRecordByUrl(url, { selectors: ['#c2'] })).key).toBe('chapter2');
  });

  it('ignores selector order and duplicates when matching a selection', async () => {
    const mock = makeChromeMock();
    vi.stubGlobal('chrome', mock);

    const url = 'https://example.com/two-blocks';
    await seedRecord(mock, makeRecord('both', { sourceUrl: url, selectors: ['#a', '#b'] }));

    const found = await findRecordByUrl(url, { selectors: ['#b', '#a', '#b'] });
    expect(found.key).toBe('both');
  });

  it('returns null for a new selection on an already captured URL', async () => {
    const mock = makeChromeMock();
    vi.stubGlobal('chrome', mock);

    const url = 'https://example.com/long-article';
    await seedRecord(mock, makeRecord('chapter1', { sourceUrl: url, selectors: ['#c1'] }));

    expect(await findRecordByUrl(url, { selectors: ['#c3'] })).toBeNull();
  });

  it('falls back to a selector-less record on the same URL', async () => {
    const mock = makeChromeMock();
    vi.stubGlobal('chrome', mock);

    const url = 'https://example.com/imported';
    await seedRecord(mock, makeRecord('imported', { sourceUrl: url }));

    const found = await findRecordByUrl(url, { selectors: ['#c1'] });
    expect(found.key).toBe('imported');
  });
});

describe('project topic source revisions', () => {
  it('handles records with only the legacy marker until topic data changes', async () => {
    const mock = makeChromeMock();
    vi.stubGlobal('chrome', mock);
    await writeRecord(makeRecord('legacy-topic-source'));
    const meta = mock.storage.local._store.get('pagetollm:rec:legacy-topic-source:meta');
    meta.projectTopicRevision = meta.topicsRevision;
    delete meta.topicsRevision;

    await updateRecord('legacy-topic-source', { progress: 50 });
    expect((await readRecord('legacy-topic-source')).topicsRevision).toBeUndefined();
    expect(meta.projectTopicRevision).toBeTruthy();
    expect(mock.storage.local._store.get('pagetollm:rec:legacy-topic-source:meta'))
      .not.toHaveProperty('projectTopicRevision');
    await updateRecord('legacy-topic-source', { topics: [{ name: 'New' }] });
    const revision = (await readRecord('legacy-topic-source')).topicsRevision;
    expect(revision).toBeTruthy();
    expect((await listRecords())[0].topicsRevision).toBe(revision);
  });

  it('changes for source edits but not progress, with authoritative listing markers', async () => {
    vi.stubGlobal('chrome', makeChromeMock());
    await writeRecord(makeRecord('project-source'));
    let revision = (await readRecord('project-source')).topicsRevision;
    expect(revision).toBeTruthy();
    await updateRecord('project-source', { progress: 50 });
    expect((await readRecord('project-source')).topicsRevision).toBe(revision);
    for (const patch of [
      { topics: [{ name: 'Changed', sentences: [1] }] },
      { sentences: ['Changed sentence.'] },
      { topic_summary_index: { Changed: ['Summary'] } },
      { sourceUrl: 'https://changed.test/' },
    ]) {
      await updateRecord('project-source', patch);
      const next = (await readRecord('project-source')).topicsRevision;
      expect(next).not.toBe(revision);
      expect((await listRecords())[0].topicsRevision).toBe(next);
      revision = next;
    }
  });
});

describe('index writes for topicsRevision', () => {
  function sortKeysDeep(value) {
    if (Array.isArray(value)) return value.map(sortKeysDeep);
    if (!value || typeof value !== 'object') return value;
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .map((field) => [field, sortKeysDeep(value[field])]),
    );
  }

  /**
   * The shared fake stores references, so mutating a read index also mutates the
   * stored one. Copy through JSON like Chrome does: undefined fields are dropped,
   * and `sortKeys` returns object keys in a different order than written.
   */
  function installCopyingStorage({ sortKeys = false } = {}) {
    const mock = makeChromeMock();
    const store = mock.storage.local._store;
    const copy = (value) => {
      if (value === undefined) return undefined;
      const cloned = JSON.parse(JSON.stringify(value));
      return sortKeys ? sortKeysDeep(cloned) : cloned;
    };
    store.set = (key, value) => Map.prototype.set.call(store, key, copy(value));
    store.get = (key) => copy(Map.prototype.get.call(store, key));
    vi.stubGlobal('chrome', mock);
    return mock;
  }

  const metaKeyOf = (key) => `pagetollm:rec:${key}:meta`;
  const storedMeta = (mock, key) => mock.storage.local._store.get(metaKeyOf(key));
  const indexedMeta = (mock, key) => mock.storage.local._store.get(INDEX_KEY).meta[key];
  const indexWrites = (mock) =>
    mock.storage.local.set.mock.calls.filter(([items]) => Object.hasOwn(items, INDEX_KEY)).length;

  /** Lists with the repair throttle cleared, so a needed repair is never hidden. */
  async function listUnthrottled() {
    _resetUpdateQueues();
    return listRecords();
  }

  async function expectSettled(mock) {
    mock.storage.local.set.mockClear();
    await reconcileRecordStorage();
    expect(indexWrites(mock)).toBe(0);
    await listUnthrottled();
    expect(indexWrites(mock)).toBe(0);
    await reconcileRecordStorage();
    expect(indexWrites(mock)).toBe(0);
  }

  it.each([{ sortKeys: false }, { sortKeys: true }])(
    'reconcile and list agree on written records (sorted keys: $sortKeys)',
    async (options) => {
      const mock = installCopyingStorage(options);
      await writeRecord(makeRecord('a', { topicsRevision: 'stale-import' }));
      await writeRecord(makeRecord('b'));

      const revision = storedMeta(mock, 'a').topicsRevision;
      expect(revision).toMatch(/^rev_/);
      expect(indexedMeta(mock, 'a').topicsRevision).toBe(revision);
      await expectSettled(mock);
    },
  );

  it.each([
    ['topics', { topics: [{ name: 'Changed', sentences: [1] }] }],
    ['sentences', { sentences: ['Changed.'] }],
    ['topic_summary_index', { topic_summary_index: { Changed: ['Summary'] } }],
  ])('a %s-only patch updates the indexed revision', async (_field, patch) => {
    const mock = installCopyingStorage();
    await writeRecord(makeRecord('a'));
    const before = storedMeta(mock, 'a').topicsRevision;

    await updateRecord('a', patch);

    const after = storedMeta(mock, 'a').topicsRevision;
    expect(after).not.toBe(before);
    expect(indexedMeta(mock, 'a').topicsRevision).toBe(after);
    mock.storage.local.set.mockClear();
    expect((await listUnthrottled())[0].topicsRevision).toBe(after);
    expect(indexWrites(mock)).toBe(0);
    await expectSettled(mock);
  });

  it('concurrent topic patches leave the last committed revision in the index', async () => {
    const mock = installCopyingStorage();
    await writeRecord(makeRecord('a'));
    mock._state.setDelay = 1;

    await Promise.all([
      updateRecord('a', { topics: [{ name: 'First' }] }),
      updateRecord('a', { status: 'splitting' }),
      updateRecord('a', { topics: [{ name: 'Second' }] }),
    ]);

    expect((await readRecord('a')).topics).toEqual([{ name: 'Second' }]);
    expect(indexedMeta(mock, 'a')).toMatchObject({
      status: 'splitting',
      topicsRevision: storedMeta(mock, 'a').topicsRevision,
    });
  });

  it.each([{ sortKeys: false }, { sortKeys: true }])(
    'a legacy record without topicsRevision settles (sorted keys: $sortKeys)',
    async (options) => {
      const mock = installCopyingStorage(options);
      await writeRecord(makeRecord('legacy'));
      const store = mock.storage.local._store;
      const { topicsRevision: _meta, ...meta } = storedMeta(mock, 'legacy');
      store.set(metaKeyOf('legacy'), meta);
      const index = store.get(INDEX_KEY);
      delete index.meta.legacy.topicsRevision;
      store.set(INDEX_KEY, index);

      await expectSettled(mock);
      await updateRecord('legacy', { progress: 50 });
      expect(indexedMeta(mock, 'legacy')).not.toHaveProperty('topicsRevision');
      await expectSettled(mock);
    },
  );

  it('a processingLog-only patch does not write the index', async () => {
    const mock = installCopyingStorage();
    await writeRecord(makeRecord('a'));
    mock.storage.local.set.mockClear();

    await updateRecord('a', { processingLog: [{ stage: 'test' }] });

    expect(mock.storage.local.set).toHaveBeenCalled();
    expect(indexWrites(mock)).toBe(0);
    await expectSettled(mock);
  });
});

describe('summary tree recovery storage', () => {
  it('reads tree states for many records in one storage call', async () => {
    const mock = makeChromeMock();
    vi.stubGlobal('chrome', mock);
    await writeRecord(makeRecord('tree-a', { status: 'done', summary_tree: { status: 'running' } }));
    await writeRecord(makeRecord('tree-b', { status: 'done' }));
    mock.storage.local.get.mockClear();
    const states = await readRecordSummaryTreeStates(['tree-b', 'missing', 'tree-a']);
    expect(mock.storage.local.get).toHaveBeenCalledTimes(1);
    expect(states.map((state) => state?.key ?? null)).toEqual(['tree-b', null, 'tree-a']);
    expect(states[2].summary_tree).toMatchObject({ status: 'running' });
    expect(await readRecordSummaryTreeStates([])).toEqual([]);
  });

  it('reads only metadata and summary output for recovery', async () => {
    const mock = makeChromeMock();
    vi.stubGlobal('chrome', mock);
    await writeRecord(
      makeRecord('tree:reader', {
        status: 'done',
        pipelineRunId: 'pipeline-1',
        html: '<p>Large article</p>',
        summary_tree: { version: 1, status: 'running', nodes: { p: { title: 'Saved' } } },
      }),
    );
    mock.storage.local.get.mockClear();
    mock.storage.local.getKeys.mockClear();
    const state = await readRecordSummaryTreeState('tree:reader');
    expect(state).toMatchObject({
      key: 'tree:reader',
      status: 'done',
      pipelineRunId: 'pipeline-1',
      summary_tree: { status: 'running', nodes: { p: { title: 'Saved' } } },
    });
    expect(readKeys(mock)).toEqual([
      'pagetollm:rec:tree%3Areader:meta',
      'pagetollm:rec:tree%3Areader:summary-output',
    ]);
    expect(mock.storage.local.getKeys).not.toHaveBeenCalled();
    expect(state).not.toHaveProperty('html');
  });

  it('atomically cancels the latest checkpoint while preserving other output', async () => {
    const mock = makeChromeMock();
    vi.stubGlobal('chrome', mock);
    await writeRecord(
      makeRecord('tree-stop', {
        status: 'done',
        summary_tree: { version: 1, status: 'running', nodes: { old: { title: 'Old' } } },
        topic_summary_index: { Topic: { text: 'Primary summary' } },
      }),
    );
    const saved = await readRecordSummaryTreeState('tree-stop');
    const save = updateRecord('tree-stop', {
      summary_tree: {
        ...saved.summary_tree,
        nodes: { latest: { title: 'Latest completed summary' } },
      },
    });
    const cancel = cancelRecordSummaryTree('tree-stop');
    await save;
    expect(await cancel).toBe(true);
    const record = await readRecord('tree-stop');
    expect(record.summary_tree).toMatchObject({
      status: 'cancelled',
      error: 'Stopped.',
      nodes: { latest: { title: 'Latest completed summary' } },
    });
    expect(record.topic_summary_index).toEqual({ Topic: { text: 'Primary summary' } });
    expect(record.status).toBe('done');
    expect(await cancelRecordSummaryTree('tree-stop')).toBe(false);
  });

  it('does not cancel terminal trees or trees on an active article pipeline', async () => {
    const mock = makeChromeMock();
    vi.stubGlobal('chrome', mock);
    await writeRecord(makeRecord('finished', { status: 'done', summary_tree: { status: 'done' } }));
    await writeRecord(
      makeRecord('processing', { status: 'splitting', summary_tree: { status: 'running' } }),
    );
    mock.storage.local.set.mockClear();
    expect(await cancelRecordSummaryTree('finished')).toBe(false);
    expect(await cancelRecordSummaryTree('processing')).toBe(false);
    expect(await cancelRecordSummaryTree('missing')).toBe(false);
    expect(mock.storage.local.set).not.toHaveBeenCalled();
  });

  it('ignores missing and future-schema records without overwriting them', async () => {
    const mock = makeChromeMock();
    vi.stubGlobal('chrome', mock);
    mock.storage.local._store.set('pagetollm:rec:future-tree:meta', {
      storageSchemaVersion: 999,
      status: 'done',
    });
    mock.storage.local._store.set('pagetollm:rec:future-tree:summary-output', {
      summary_tree: { status: 'running' },
    });
    expect(await readRecordSummaryTreeState('missing')).toBeNull();
    expect(await readRecordSummaryTreeState('future-tree')).toBeNull();
    expect(await cancelRecordSummaryTree('future-tree')).toBe(false);
    expect(mock.storage.local.set).not.toHaveBeenCalled();
  });
});

// Arbitrary record keys must never acquire an internal coordination lock.
describe('record lock namespaces', () => {
  it.each([MUTATION_QUEUE_KEY, INDEX_KEY, 'rec:pagetollm:index'])(
    'can mutate and delete a record named %s without blocking later writes',
    async (key) => {
      vi.stubGlobal('chrome', makeChromeMock());
      await writeRecord(
        makeRecord(key, {
          status: 'done',
          summary_tree: { status: 'running' },
        }),
      );
      await updateRecord(key, { text: 'Updated article' });
      await putTopicSummaryCheckpoint(key, 'Topic', { text: 'Summary' });
      const record = await readRecord(key);
      await putSourceSummaryUnit(key, {
        unitId: 'unit',
        contentRevision: record.contentRevision,
        text: 'Cached summary',
      });
      const pendingLog = appendProcessingLog(key, 'test');
      await flushProcessingLog(key);
      await pendingLog;
      expect(await cancelRecordSummaryTree(key)).toBe(true);
      expect(await readRecord(key)).toMatchObject({
        text: 'Updated article',
        topic_summaries: { Topic: { text: 'Summary' } },
        source_summary_units: { unit: { text: 'Cached summary' } },
        processingLog: [{ stage: 'test' }],
      });
      expect((await listRecords()).map((item) => item.key)).toContain(key);
      // Also exercise cleanup after a worker restart for previously imported keys.
      _resetUpdateQueues();
      await deleteRecord(key);
      expect(await readRecord(key)).toBeNull();
      await writeRecord(makeRecord('later-record'));
      expect((await listRecords()).map((item) => item.key)).toEqual(['later-record']);
    },
  );
});

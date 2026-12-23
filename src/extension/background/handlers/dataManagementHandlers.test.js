import { describe, expect, it, vi } from 'vitest';
import { MSG } from '../../../shared/runtime/messages.js';
import { createSummaryTreeJobs } from '../summaryTreeJobs.js';
import { createDataManagementHandlers } from './dataManagementHandlers.js';

describe('data management handlers', () => {
  it('blocks starts and recovery through overlapping resets and reopens after a failed clear', async () => {
    const listRunningKeys = vi.fn(async () => ['old']);
    const runSummaryTree = vi.fn(async () => {});
    const jobs = createSummaryTreeJobs({
      logger: { error: vi.fn() },
      listRunningKeys,
      runSummaryTree,
    });
    const first = Promise.withResolvers();
    const second = Promise.withResolvers();
    const clearAllExtensionData = vi
      .fn()
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise);
    const handlers = createDataManagementHandlers({
      pipelineSupervisor: { activeJobPromises: () => [], cancelAll: vi.fn() },
      chatService: { activeCompletionJobs: () => [], cancelAll: vi.fn() },
      treeJobs: [jobs],
      metricsClears: [],
      clearAllExtensionData,
    });
    const reset = handlers[MSG.deleteAllExtensionData];
    const a = reset.handle();
    const b = reset.handle();
    await vi.waitFor(() => expect(clearAllExtensionData).toHaveBeenCalledTimes(2));
    first.resolve();
    await a;
    expect(await jobs.start('manual')).toBe(false);
    await jobs.resumeInFlight();
    expect(listRunningKeys).not.toHaveBeenCalled();
    expect(runSummaryTree).not.toHaveBeenCalled();

    second.reject(new Error('clear failed'));
    await expect(b).rejects.toThrow('clear failed');
    expect(await jobs.start('new')).toBe(true);
    await Promise.all(jobs.activeJobPromises());
    expect(runSummaryTree).toHaveBeenCalledOnce();
  });

  it('stops and drains all tree jobs alongside pipeline and chat jobs before clearing storage', async () => {
    const events = [];
    let releasePipeline;
    let releaseChat;
    let releaseTreeA;
    let releaseTreeB;

    const pipelinePromise = new Promise((resolve) => {
      releasePipeline = resolve;
    }).then(() => events.push('pipelineSettled'));
    const chatPromise = new Promise((resolve) => {
      releaseChat = resolve;
    }).then(() => events.push('chatSettled'));
    const treeAPromise = new Promise((resolve) => {
      releaseTreeA = resolve;
    }).then(() => events.push('treeASettled'));
    const treeBPromise = new Promise((resolve) => {
      releaseTreeB = resolve;
    }).then(() => events.push('treeBSettled'));

    const pipelineSupervisor = {
      activeJobPromises: vi.fn(() => [pipelinePromise]),
      cancelAll: vi.fn(() => events.push('pipelineCancelAll')),
    };
    const chatService = {
      cancelAll: vi.fn(() => events.push('chatCancelAll')),
      activeCompletionJobs: vi.fn(() => [chatPromise]),
    };
    const treeJobsA = {
      pauseAdmissions: () => vi.fn(),
      stopAll: vi.fn(async () => events.push('treeAStopAll')),
      activeJobPromises: vi.fn(() => [treeAPromise]),
    };
    const treeJobsB = {
      pauseAdmissions: () => vi.fn(),
      stopAll: vi.fn(async () => events.push('treeBStopAll')),
      activeJobPromises: vi.fn(() => [treeBPromise]),
    };
    const clearMetrics = vi.fn(async () => events.push('clearMetrics'));
    const clearAllExtensionData = vi.fn(async () => events.push('clearAllExtensionData'));

    const handlers = createDataManagementHandlers({
      pipelineSupervisor,
      chatService,
      treeJobs: [treeJobsA, treeJobsB],
      getStorageOverview: vi.fn(),
      clearAllExtensionData,
      metricsClears: [clearMetrics],
    });

    const pendingReset = handlers[MSG.deleteAllExtensionData].handle({});
    await vi.waitFor(() => {
      expect(treeJobsA.stopAll).toHaveBeenCalledOnce();
      expect(treeJobsB.stopAll).toHaveBeenCalledOnce();
    });
    expect(clearMetrics).not.toHaveBeenCalled();
    expect(clearAllExtensionData).not.toHaveBeenCalled();

    releaseTreeA();
    releaseTreeB();
    await Promise.resolve();
    expect(clearAllExtensionData).not.toHaveBeenCalled();

    releasePipeline();
    releaseChat();

    await expect(pendingReset).resolves.toEqual({ ok: true });
    expect(events.slice(0, 4)).toEqual([
      'pipelineCancelAll',
      'chatCancelAll',
      'treeAStopAll',
      'treeBStopAll',
    ]);
    expect(events.slice(-2)).toEqual(['clearMetrics', 'clearAllExtensionData']);
  });
});

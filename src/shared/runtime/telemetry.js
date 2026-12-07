// Realm-neutral telemetry protocol constants. Both bundled UI code and the
// unbundled extension worker import these ids without depending on each
// other's implementation modules.

export const LLM_TASK_TYPES = Object.freeze({
  TOPIC_RANGES: 'topic_ranges',
  TOPIC_RESPLIT: 'topic_resplit',
  TOPIC_BOUNDARIES: 'topic_boundaries',
  TOPIC_LABELS: 'topic_labels',
  ARTICLE_SUMMARY: 'article_summary',
  TOPIC_SUMMARY_FROM_SOURCE: 'topic_summary_from_source',
  ARTICLE_SUMMARY_MERGE: 'article_summary_merge',
  SUMMARY_TREE_SUMMARY: 'summary_tree_summary',
  SUMMARY_TREE_TOPICS: 'summary_tree_topics',
  SUMMARY_TREE_DECISIONS: 'summary_tree_decisions',
  CHAT_ANSWER: 'chat_answer',
  CHAT_SYNTHESIS: 'chat_synthesis',
  CHAT_PAGE_SCAN: 'chat_page_scan',
  CHAT_PAGE_AGENT: 'chat_page_agent',
  CANVAS_QUERY_RANK: 'canvas_query_rank',
  UNKNOWN: 'unknown',
});

// Primary topic-splitting strategies. Pipeline logs and split metrics share these ids.
export const TOPIC_SPLITTER_KINDS = Object.freeze({
  COMPLETION: 'llm',
  DECISION: 'decision',
});

export const CHAT_TOOL_OUTCOMES = Object.freeze({
  HIGHLIGHTED: 'highlighted',
  BUDGET_EXHAUSTED: 'budget_exhausted',
  OVERLAP_SKIPPED: 'overlap_skipped',
  UNKNOWN_TOOL: 'unknown_tool',
  INVALID_ARGUMENTS: 'invalid_arguments',
  OUT_OF_RANGE: 'out_of_range',
  OUT_OF_CHUNK: 'out_of_chunk',
  PAINT_FAILED: 'paint_failed',
  // Tools other than highlight_span (e.g. an excerpt chat's read_page).
  TOOL_RESULT: 'tool_result',
  TOOL_FAILED: 'tool_failed',
});

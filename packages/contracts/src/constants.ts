/**
 * Tunable constants, manifest section 4.2.
 * Every magic number in the codebase must come from here.
 */

export const INGEST_WINDOW_DAYS = 7;
export const PROFILE_WINDOW_DAYS = 180;
export const STYLE_WINDOW_DAYS = 180;
export const STYLE_MIN_CORPUS = 100;
export const STYLE_TARGET_CORPUS = 400;
export const FOLDER_SAMPLE_SIZE = 25;
export const MAX_ROUTING_TARGETS = 50;

export const BODY_MAX_CHARS = 6000;
export const BODY_HEAD_CHARS = 4000;
export const BODY_TAIL_CHARS = 2000;

export const CONF_AUTO_COMMIT = 0.85;
export const CONF_REVIEW_FLOOR = 0.6;
export const VECTOR_SHORTCUT_ABS = 0.82;
export const VECTOR_SHORTCUT_MARGIN = 0.15;
export const SENDER_RULE_MIN_N = 20;
export const SENDER_RULE_MIN_PURITY = 0.95;

export const DEFERRED_MOVE_QUIET_SECONDS = 60;
export const DEFERRED_MOVE_SWEEP_HOURS = 24;

export const GRAPH_BATCH_SIZE = 20;
export const GRAPH_PAGE_SIZE = 50;
export const SUBSCRIPTION_MINUTES = 4230;
export const SUBSCRIPTION_RENEW_BEFORE_MINUTES = 720;

export const MAX_MOVES_PER_MAILBOX_PER_HOUR = 300;
export const MAX_DRAFTS_PER_MAILBOX_PER_HOUR = 30;

/* --- Derived limits referenced by more than one module ------------------- */

/** Category confidence commits at a lower bar than folders (manifest 8.5). */
export const CONF_CATEGORY_COMMIT = 0.7;
/** Never propose more than three categories on one message (manifest 8.7). */
export const MAX_CATEGORIES_PER_MESSAGE = 3;
/** Folder candidates shown to the adjudicating model (manifest 8.4). */
export const VECTOR_FOLDER_CANDIDATES = 5;
/** Nearest historical messages used as few-shot evidence (manifest 8.4). */
export const VECTOR_MESSAGE_NEIGHBOURS = 10;
/** hnsw.ef_search applied per retrieval session (manifest 8.4). */
export const HNSW_EF_SEARCH = 100;
/** Escalate when the body exceeds this estimated token count (manifest 8.6). */
export const ESCALATE_BODY_TOKENS = 4000;
/** Escalate when the thread is deeper than this (manifest 8.6). */
export const ESCALATE_THREAD_DEPTH = 6;
/** Characters of estimated text per token; do not call a tokeniser (manifest 8.1). */
export const CHARS_PER_TOKEN = 3.6;
/** Taxonomy digest ceiling in tokens (manifest 9.1). */
export const TAXONOMY_DIGEST_MAX_TOKENS = 4000;
/** Retrieved context notes ceiling in tokens (manifest 9.4, architecture 9.5). */
export const CONTEXT_NOTE_MAX_TOKENS = 1500;
export const CONTEXT_NOTE_TOP_K = 5;
/** Thread turns shown to the drafter (manifest 9.4). */
export const DRAFT_THREAD_TURNS = 6;
/** Draft word count tolerance either side of target (manifest 9.4). */
export const DRAFT_WORD_TOLERANCE = 0.4;
/** Sent messages shown to the style-card model (manifest 9.3). */
export const STYLE_CARD_SAMPLE_SIZE = 40;
/** Hard cap on the style corpus, sampled evenly across the window (manifest 10.3). */
export const STYLE_CORPUS_CAP = 800;
/** Minimum samples in a recipient class before it gets its own style entry. */
export const STYLE_CLASS_MIN_SAMPLES = 10;
/** Minimum words for a sent message to enter the style corpus (manifest 10.3). */
export const STYLE_MIN_WORDS = 15;
/** Minimum words of added text for a forward to count (manifest 10.3). */
export const STYLE_MIN_FORWARD_WORDS = 20;
/** Maximum proportion of quoted text tolerated in a corpus message (manifest 10.3). */
export const STYLE_MAX_QUOTE_RATIO = 0.8;
/** Voyage batch ceiling (manifest 9.6). */
export const EMBED_BATCH_SIZE = 128;
/** Embedding input truncation (manifest 9.6). */
export const EMBED_MAX_CHARS = 8000;
/** Vector dimensionality. Changing this requires a full re-embed migration. */
export const EMBEDDING_DIMENSIONS = 1024;
/** Sliding window: 80 percent of the Graph limit (manifest 7.2). */
export const GRAPH_WINDOW_REQUESTS = 8000;
export const GRAPH_WINDOW_MINUTES = 10;
/** Refresh the access token this far ahead of expiry (manifest 7.3). */
export const TOKEN_REFRESH_WINDOW_MS = 5 * 60_000;
/** Moves committed per mailbox per deferred sweep (manifest 8.8). */
export const DEFERRED_SWEEP_BATCH = 200;
/** Duplicate suppression window for prefilter rule R9 (manifest 8.3). */
export const DUPLICATE_WINDOW_DAYS = 7;
/** Edit distance above which a draft edit feeds the style corpus twice (manifest 8.10). */
export const DRAFT_EDIT_SIGNIFICANT = 0.25;
/** Corrections needed before a sender rule flips (manifest 8.10). */
export const FEEDBACK_CORRECTIONS_TO_OVERRIDE = 2;
/** Days a new mailbox spends in shadow mode before promotion is offered. */
export const SHADOW_PERIOD_DAYS = 7;

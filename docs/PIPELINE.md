# Town Council Pipeline Guide

Last updated: 2027-01-01

## 1) Purpose and Boundaries

### What this document covers
This document explains how Town Council's pipeline works end-to-end, including:
- batch processing flow (`pipeline/run_pipeline.py`)
- async write/generation flow (`api/task_routes.py`, `api/task_dispatch.py`, and
  the queue-specific Celery task owners)
- inference, data freshness, observability, and failure handling

### What this document does not replace
- `README.md`: setup and quickstart
- `ARCHITECTURE.md`: stable system boundaries/contracts
- `docs/OPERATIONS.md`: commands, troubleshooting procedures, and runbooks

### Why this exists
Pipeline behavior spans multiple modules and services; onboarding is slower if contributors only see isolated files or command snippets. This guide connects those pieces into one operational model.

## 2) Pipeline Mental Model

Town Council uses two complementary pipelines:

1. Batch pipeline (dataset-wide, offline):
- executes broad enrichment/indexing work across many records
- primary entrypoint: `pipeline/run_pipeline.py`

2. Async pipeline (record-scoped, on demand):
- executes user-triggered writes and generation through background tasks
- primary entrypoints: protected routes in `api/task_routes.py`, dispatch in
  `api/task_dispatch.py`, and queue-specific Celery task owners

### Why both pipelines exist
- Batch pipeline provides broad consistency and index freshness.
- Async pipeline provides bounded-latency, user-driven regeneration without blocking request threads.

## 3) Batch Pipeline Walkthrough (`pipeline/run_pipeline.py`)

### Stage A: Setup and ingest prerequisites
- `db_migrate.py`
- `seed_places.py`
- `promote_stage.py`
- `downloader.py` facade plus focused `downloader_*` helpers

Why this exists:
- Later stages assume canonical rows, valid schema, and local files already present.
- `db_migrate.py` is the single supported schema entrypoint. It migrates fresh
  databases, adopts supported unversioned databases through frozen migration
  history, and upgrades versioned databases to the current Alembic head.
- Alembic owns the baseline and every post-baseline revision.
- The numbered migration history through v10 is frozen adoption history, not a
  second path for new schema changes.
- `seed_places.py` and `promote_stage.py` require a migrated schema and fail
  rather than creating missing tables.

### Stage B: Parallel document processing
`run_parallel_processing()` finds records needing extraction or extraction-state repair and processes them in chunked parallel workers.

Tika extraction requests XHTML so real page boundaries survive conversion to
`[PAGE N]` markers. Paragraph breaks and escaped source characters are preserved
when markup is removed. Existing stored text is not rewritten automatically.

Per-record behavior in `process_document_chunk()`:
- extract text when needed
- compute/repair `content_hash`
- persist extraction lifecycle state (`pending` / `complete` / `failed_terminal`)
- commit per record

Why this exists:
- Chunked parallelism improves throughput.
- Per-record commits preserve partial progress if a later record fails.

### Extraction lifecycle state
- `catalog.extraction_status` is now the durable extraction backlog contract:
  - `pending`: extraction still eligible for batch work
  - `complete`: content exists and extraction succeeded or was backfilled from existing content
  - `failed_terminal`: deterministic extraction failure hit the retry budget and is excluded from the default batch backlog
- `catalog.extraction_attempted_at`, `catalog.extraction_attempt_count`, and `catalog.extraction_error` make repeated failures visible instead of silently retrying forever.
- Backfill rule for pre-existing rows:
  - `content` present => `complete`
  - `content` absent => `pending`
- NLP-only work stays independent from extraction state:
  - rows with `content` present and missing `entities` remain batch-eligible even when extraction is already `complete`
  - `pipeline/nlp_worker.py` remains the import facade; focused `pipeline/nlp_entity_*` modules own candidate text, model loading, and extraction policy.

Why this exists:
- Prevents permanent extraction failures from hiding the true backlog.
- Keeps already-extracted rows eligible for downstream enrichment without forcing re-extraction.

### Stage C: Derived generation backfills
- in-process maintenance agenda segmentation backfill
- in-process maintenance summary hydration backfill

Why this exists:
- Agenda summaries depend on structured `AgendaItem` rows, so segmentation must run before summary hydration.
- Batch pipeline hydration now owns the missing derived-state stages instead of leaving summaries to ad hoc per-record API calls.
- Summary hydration reuses the existing task logic, so low-signal blocking, grounding checks, and stale/cached semantics stay consistent with the async path.
- Script entrypoints such as `scripts/backfill_agenda_segmentation.py` and `scripts/backfill_summaries.py` remain available as manual operator tools, but they are no longer the canonical batch stage implementation.

### Maintenance hydration paths
The broad batch pipeline is no longer the only supported way to move recovered catalogs through extract -> segment -> summarize:

- `pipeline/run_pipeline.py` remains the canonical broad hydrator facade for corpus-wide backlog work; focused `pipeline/run_pipeline_*` modules own step execution, onboarding scope, catalog selection, extraction chunks, and parallel scheduling.
- `scripts/staged_hydrate_cities.py` is the city-wide backlog facade when one or more cities need bounded, checkpointable segmentation and summary progress; focused hydration helpers own chunking, snapshots, output rendering, and segment-city dispatch through `scripts/segment_city_corpus.py`.
- `scripts/hydrate_repaired_city_catalogs.py` is the repaired-catalog facade for city-scoped `agenda` catalogs that already exist in Postgres/local storage but still need missing derived state; focused hydration helpers own selectors, extract, segment, summary, and run-status lifecycle.

Key repaired-city selector contract:
- default selection is state-based and city-scoped, not URL-family-based
- the helper targets city `agenda` catalogs that are still missing required extract / segment / summary work
- `--url-substring` is optional narrowing only, for operators who intentionally want to constrain a run to one recovered source family

Why this exists:
- recovered agenda URLs are not always from one portal shape such as `ElectronicFile.aspx`
- widening repaired hydration to city + repair state lets recovered `View.ashx?...` style agendas use the same supported maintenance path instead of requiring manual extraction backfills

Operational commands and troubleshooting stay in [`docs/OPERATIONS.md`](OPERATIONS.md).

### Stage D: Post-processing and indexing
- `table_worker.py`
- `run_batch_enrichment.py`
- `topic_worker.py` (CLI/backfill facade) and `topic_generation.py` facade plus focused `topic_generation_*` modules
- `indexer.py` facade plus `indexer_documents.py` and `indexer_meilisearch.py`

Why this exists:
- These depend on extracted/normalized content from earlier stages.
- Entity enrichment happens after the core extract -> segment -> summarize path instead of inside extraction chunk workers.
- Search and UI behavior depends on this final indexing step.

Person records are not derived from meeting documents. The explicit
`scripts/sync_rosters.py` operator path ingests independently approved roster
sources outside the profiled batch pipeline. Cities without current roster
authorization expose source records but no people-facing data.

## 4) Async Task Pipeline Walkthrough

### Request lifecycle
1. UI/client calls protected write endpoint (for example `POST /summarize/{catalog_id}`).
2. API enqueues a Celery task.
3. Worker executes task logic and persists outputs.
4. Client polls `GET /tasks/{task_id}` until terminal state.

### Task families and writes
- `extract`: refreshes canonical content (`catalog.content`), `content_hash`, and extraction lifecycle state.
- `segment`: computes structured agenda items and segmentation status fields.
- `summarize`: writes summary outputs and source-hash linkage.
- `topics`: writes topic outputs and source-hash linkage.
- `votes`: runs vote extraction/update logic over agenda items.

Vote extraction matches the whole outcome label. For example, "approved
unanimously" means the motion passed, but "not approved" is not a recognized
label. An unsupported label or a nonfinite confidence value fails that item
without replacing its stored vote. An explicit `unknown` can still carry a
tally. Even a forced run skips votes marked `manual` or `legistar`.
After segmentation, the agenda reloads saved rows to show the latest outcomes,
vote sources and available counts. Missing vote details do not mean that no
vote took place. Check the minutes. When requests overlap, only the latest
one can update the rows, loading message or error. If a status refresh fails,
the card still shows saved rows without a "Not generated yet" badge.

The summary check compares the headline (`BLUF:`) and each claim with the
source separately. A supported bullet cannot make up for an unsupported
headline. If a generated agenda brief loses its headline, the pipeline builds
the brief from the agenda items instead. For minutes, an unsupported headline
returns `blocked_ungrounded` and leaves the previous summary and its source
hash intact. Matching words can flag unrelated claims, not prove accuracy.

The expanded record reads the saved summary and its status together. It
withholds outdated summaries and earlier summaries that counted headings as
business. If generation returned a source excerpt instead, the card labels
it as an excerpt and explains why. If a new summary fails the grounding check,
the card explains the failure separately from any saved summary. After the
server accepts a regeneration request, an old search result cannot confirm
the new summary. If the refresh fails, the card keeps previously confirmed
text or offers a retry. Full Text retains the original list numbers and
bullets for comparison. These display rules do not rewrite records.

Agenda cleanup excludes exact notice and procedural headings at candidate
acceptance, without changing whole-page parser selection. A single-page source
with both a standalone cancellation-notice heading and a meeting-canceled
heading yields no agenda items, even if a provider or unrelated structured
source suggests business. Numbered items, record anchors, body fields, separate
live agenda headings, non-first page markers, and recognized multipage evidence
make this conservative check abstain. Printed page totals also count: `Page 1
of 2` is not a complete notice even if the other page has no extracted text.
This check does not validate unsupported pagination formats or an unmarked
partial source. Cancellation mentions alone do not cancel a live agenda;
standalone canceled/cancelled headings are excluded only as candidates.

Before replacing an agenda, the task, worker, and maintenance paths check that
all document links and stored items point to the same meeting. If ownership is
unclear or any item has votes, raw history, or a Legistar matter link, the
refresh stops. Even a confirmed cancellation cannot erase that evidence.

An empty or whitespace-only result can clear existing rows only for a
cancellation notice with a document page count of one or a printed `Page 1 of 1`,
and no conflicting page evidence. A lone `[PAGE 1]` marker is not enough:
older extractions could omit unreadable attachments. New extractions keep
blank page markers when another page has text.

When replacement stops, the stored rows and their hash stay intact.
The existing task wrapper may record that
failed attempt and retry; it does not mark the catalog empty or remove its old
business. Normal and maintenance backfills record the failure for that catalog
and continue to the next selected record. New catalogs without stored rows can
still record an empty result.
The API's `agenda_items_count` counts current stored rows for that catalog.
`agenda_segmentation_item_count` remains recorded attempt metadata; a failed
attempt can report zero there while older business remains available.
Legistar candidates must match the stored event's source URL to exactly one
returned `EventInSiteURL`. A shared date is not enough to identify a meeting.
Missing or ambiguous identity uses the existing source-content fallback;
structured-source item thresholds are unchanged. Participation and notice
headings are excluded without rejecting business merely for discussing public
records, accessibility, or participation policy.
Source acceptance belongs to the resolver. HTML that fails its quality check
cannot become authoritative later just because several headings were parsed.
A quality-qualified partial HTML source may still supplement fallback items;
the existing portal-noise filter and title deduplication apply to that supplement.
Other Legistar matters retain their source IDs even when their
titles resemble scaffolding or contain street addresses. A source ID is not,
by itself, proof of the correct meeting, extraction method, or source page.

Stored agenda responses use a neutral catalog source label: segmentation
completion does not establish whether rows came from Legistar, HTML, or AI.
The UI keeps a verification warning and the original document link, but omits
item-level page links until their relationship to the physical source is
established. Existing stored text and page numbers are not rewritten by this
display correction.

The mixed text-extraction branch reports `source_used=text_fallback` in task
results. It may contain model output, heuristic recovery, or qualified HTML
supplements. `llm_fallback_invoked` records an attempted extraction path, not
proof that model generation succeeded. Deterministic summaries retain extracted
titles and descriptions without inferring priority, decisions, or impacts from
item counts or keywords. Missing extracted fields are not evidence that the
source document omits those facts. Interactive and maintenance summaries share
this wording while retaining their existing output limits.

When segmentation uses the text fallback, item numbers and source record IDs
identify business boundaries. Mastheads and introduced attendance, quorum, and
applicant lists are document context, not separate agenda items. A later
independent paragraph or explicit business boundary remains eligible.
List-introduction detection keeps the first source-line boundary: an applicant
or quorum introduction in the narrative does not discard an otherwise eligible
title. The introduction still sets context for filtering subsequent list rows.
Lowercase continuation lines remain part of the introduction, not separate titles.
Clocks are preserved before title formatting; a time within business text does not
make it a schedule heading.
Schedule checks reuse the governing-body label matcher after removing a leading
time. Applicant-list checks require name-style casing as well as the existing
name check; mixed-case business prose is not discarded as a person's name.
The existing composite end check recognizes
"NOTICE TO THE PUBLIC" as a legal-tail heading, without treating adjournment
alone as terminal. Exact OCR-spacing duplicates use the existing document
deduper; its fuzzy threshold and winner selection are unchanged.

Item numbers and source record IDs
help keep titles together within their source paragraph. Only title-associated
IDs anchor items before a numbered block; body-field mentions do not. Record IDs
are removed as complete leading identifiers, not partial list numbers. A title
with a source record ID is not rejected solely for resembling a person's name;
notice and other content checks still apply. Body-field-only paragraphs do not
become titles. Record IDs remain in descriptions without joining separate
paragraphs. Numbered descriptions retain
source text, not a generic section label. Cancellation text does not suppress an
entire document: the text fallback cannot establish which meeting a notice
belongs to. Cancellation notices can still produce noise, and the fallback does
not guarantee a complete account of business in minutes or public comments.

`pipeline/tasks.py` owns default-queue task identities, retries, and sessions;
`pipeline/enrichment_tasks.py` owns topic generation on the enrichment queue;
and `pipeline/semantic_tasks.py` owns embedding hydration on the semantic
queue. Focused task modules call their domain owners directly; no task facade
bag or injected callable layer sits between an entrypoint and its task family.

Why this exists:
- Heavy extraction/generation work is isolated from synchronous API reads.
- Task lifecycle makes long-running work observable and retryable.

### Summary hydration ownership
- Canonical batch hydration (`pipeline/run_pipeline.py`) now includes:
  - agenda segmentation backfill
  - summary hydration backfill
- The async summary endpoint still exists for record-scoped regeneration, force refreshes, and UI-driven repair.
- Agenda catalogs are not batch-selected for summary generation until segmentation has already produced `AgendaItem` rows.
- Summary persistence happens before best-effort semantic embedding dispatch.
  - if `embed_catalog_task.delay(...)` fails to dispatch, the summary result still remains committed
  - this is why operators can see `embed_catalog_task.dispatch_failed ...` noise during successful summary hydration runs

Why this exists:
- Keeps batch hydration and UI-triggered regeneration aligned on the same summary contract.
- Prevents the batch pipeline from churning on guaranteed `not_generated_yet` agenda summaries.

### Incremental search sync contract
- `reindex_catalog(catalog_id)` is now catalog-authoritative for Meilisearch.
- A single-catalog reindex must:
  - upsert the catalog's meeting document
  - delete existing agenda-item documents for that `catalog_id`
  - insert the current agenda-item documents for that `catalog_id`
- Async tasks use this incremental path after successful extract, summarize, topics, votes, and segmentation updates.
- Meilisearch schema/settings work stays on the full setup path only; task-driven reindex does not reapply index settings.

Why this exists:
- Keeps search freshness aligned with Postgres after record-scoped updates.
- Avoids blocking async tasks on schema-level Meilisearch operations.

### Gating vs non-gating (operational)
In soak/task orchestration contexts, not all failures are weighted equally (for example extract can be non-gating while segment/summarize is gating).

Why this exists:
- Keeps baseline reliability judgments tied to user-visible generation stages.

## 5) OCR Extraction Path

### OCR decision flow (`pipeline/extractor.py`)
1. First pass always uses Tika with `X-Tika-PDFOcrStrategy: no_ocr` (fast, digital text layer only).
2. If extracted text is present and has at least the minimum threshold, return it.
3. If text is empty/too short and OCR fallback is enabled, retry with `X-Tika-PDFOcrStrategy: ocr_only` (slower, CPU-heavy).
4. Apply text post-processing and persist cleaned text.
5. Ensure extracted text contains `[PAGE N]` markers for deep-linking and downstream page-aware logic.

Why this exists:
- Most civic PDFs already contain selectable text; always-on OCR wastes time and CPU.
- OCR fallback recovers scanned/image-heavy packets when digital text is missing or weak.

### Where OCR is triggered

| Path | Trigger | OCR behavior | Cache/force behavior |
|---|---|---|---|
| Batch pipeline (`pipeline/run_pipeline.py` -> extraction paths) | Batch processing records that need extraction | Uses config defaults through extractor (`TIKA_OCR_FALLBACK_ENABLED`) | No API force flag; behavior follows pipeline extraction conditions |
| Async API (`POST /extract/{catalog_id}` in `api/task_routes.py`) | User-triggered re-extraction, optional `ocr_fallback=true` | Passes `ocr_fallback` query flag into task | API short-circuits to `cached` when `force=false` and content length is already substantial |
| Async task (`extract_text_task` in `pipeline/tasks.py`) | Celery worker execution for one catalog | Calls `reextract_catalog_content(..., ocr_fallback=...)`, which passes per-call OCR setting into extractor | Returns `cached` unless `force=true` when existing text meets minimum chars; updates content/hash only on successful extraction |

### OCR/Tika configuration fallbacks

`pipeline/config_processing.py` owns the loader fallbacks below, while runtime
profiles and `docker-compose.yml` can override them. The standard Compose
services currently enable `TIKA_OCR_FALLBACK_ENABLED`; operators should check
both the loader and active runtime configuration when diagnosing extraction.

| Variable | Loader fallback | Meaning |
|---|---|---|
| `TIKA_OCR_FALLBACK_ENABLED` | `false` | Enables second-pass OCR when first-pass text is empty/too short |
| `TIKA_MIN_EXTRACTED_CHARS_FOR_NO_OCR` | `800` | Minimum chars for first-pass text to be considered good enough |
| `TIKA_TIMEOUT_SECONDS` | `60` | Request timeout for a single Tika extraction call |
| `TIKA_RETRY_BACKOFF_MULTIPLIER` | `2` | Backoff multiplier across up to 3 extractor attempts |
| `TIKA_PDF_SPACING_TOLERANCE` | unset | Optional PDFBox spacing tuning header (off by default) |
| `TIKA_PDF_AVG_CHAR_TOLERANCE` | unset | Optional PDFBox average-char tuning header (off by default) |

### OCR failure and triage notes
- Fail-fast cases (no retry path): catalog missing, missing/placeholder location, unsafe path, or missing file on disk.
- Retryable extraction failure in async task flow: `"Extraction returned empty text"` is treated as transient and retried by Celery (`max_retries=3`).
- Extractor-level retry behavior: each Tika strategy call retries up to 3 attempts with backoff.
- Operational re-extraction entrypoint: see `docs/OPERATIONS.md` (`POST /extract/{catalog_id}?force=true&ocr_fallback=true`).

Why this exists:
- Makes OCR behavior explicit for debugging slow extraction, empty-text errors, and scan-heavy document recovery.

## 6) Inference Layer and Policy

### Core modules
- `pipeline/llm.py`: LocalAI facade for product and fallback policy
- `pipeline/local_ai_agenda_compat.py`, `pipeline/local_ai_provider_calls.py`: focused LocalAI compatibility and provider-call helpers
- `pipeline/agenda_extraction.py`: agenda-extraction facade for prompt/parser/fallback compatibility
- `pipeline/agenda_extraction_parser.py`, `pipeline/agenda_extraction_fallback.py`, `pipeline/agenda_extraction_acceptance.py`, `pipeline/agenda_extraction_pages.py`, `pipeline/agenda_extraction_noise.py`, `pipeline/agenda_extraction_numbered.py`, `pipeline/agenda_extraction_paragraphs.py`, `pipeline/agenda_extraction_diagnostics.py`: focused agenda-extraction implementation modules
- `pipeline/http_inference_provider.py`: HTTP transport adapter for Ollama and
  OpenAI-compatible protocols, backed by focused `pipeline/http_inference_*`
  helpers
- `pipeline/inprocess_inference_provider.py`: in-process llama transport abstraction
- `pipeline/inference_provider_contract.py`: provider protocol and typed error contract
- `pipeline/provider_telemetry.py`: provider telemetry formatting and direct
  metric-recorder invocation

HTTP retries remain transport-local in `pipeline/http_inference_attempts.py`.
Tests patch HTTP, configuration, and telemetry names at their implementation
modules. Provider substitutes implement the `InferenceProvider` protocol defined
in `pipeline/inference_provider_contract.py`.

### Typed provider errors
- `ProviderTimeoutError`
- `ProviderUnavailableError`
- `ProviderResponseError`

Provider mapping semantics:
- `ProviderTimeoutError` / `ProviderUnavailableError`: retryable transport path.
- `ProviderResponseError`: deterministic response-contract failure path (no transport retry loop).
- HTTP payload/contract failures (for example malformed JSON, missing/empty response field, HTTP 4xx) are treated as `ProviderResponseError`.

Why this exists:
- Task orchestration must distinguish retryable transport failures from deterministic response failures.

### Local-first and fail-fast constraints
- Local-first defaults for contributor workflows.
- Optional remote acceleration is opt-in.
- No silent remote/local fallback policy.

Why this exists:
- Preserves reproducibility and avoids hidden mode shifts during baseline operations.

## 7) Data Contracts and Freshness

### Freshness keys and state contracts
- `catalog.content_hash`: hash of extracted text version.
- `catalog.agenda_items_hash`: normalized structured-agenda hash used for agenda-summary freshness.
- `catalog.summary_source_hash`: source hash tied to the current summary input.
- `catalog.topics_source_hash`: source hash tied to current topics.
- Agenda segmentation status fields on `catalog`.

### Stale vs fresh behavior
If source hashes diverge, derived values can be marked stale and regeneration paths are exposed via API/task flows.

Why this exists:
- Prevents presenting outdated derived outputs as current truth.
- Makes regeneration explicit and auditable.

### Agenda-summary coupling
Agenda summaries are derived from segmented agenda items, not arbitrary raw text.

Freshness contract:
- non-agenda summaries use `content_hash`
- agenda summaries use `agenda_items_hash`
- agendas with `agenda_segmentation_status=empty` use `content_hash` for their deterministic empty-agenda summaries
- `summary_source_hash` stores whichever governing input hash applies to that catalog

Why this exists:
- Prevents drift between Structured Agenda and AI Summary.

## 8) Observability and Soak Linkage

### Pipeline observability surfaces
- API metrics endpoint (`/metrics`)
- Worker metrics exporter
- Provider telemetry series (`tc_provider_*`)
- Provider telemetry backend health gauge (`tc_provider_metrics_backend_up`)
- Task-level duration/failure/retry signals

### Soak integration points
- daily task run artifact (`tasks.jsonl`, `day_summary.json`)
- metrics snapshot artifacts (`api_metrics.prom`, `worker_metrics.prom`)
- 7-day evaluation output (`soak_eval_7d.json`, `soak_eval_7d.md`)

### Why confidence and inconclusive semantics exist
Telemetry can be missing/degraded even when some tasks complete; promotion decisions need explicit confidence semantics (`PASS`/`FAIL`/`INCONCLUSIVE`) rather than collapsing missing evidence into ambiguous outcomes.

## 9) Failure Mode Matrix

| Signature | Likely Root Cause | First Places to Check | Why Check Order Works |
|---|---|---|---|
| `missing_task_id` | API enqueue/write endpoint response issue | `api/task_routes.py`, `api/task_dispatch.py`, endpoint response payload, task queue health | Fastest way to confirm enqueue contract break |
| `task_poll_timeout` | worker backlog/inference stall/timeout budget mismatch | `pipeline/tasks.py`, worker logs, runtime profile timeouts, queue metrics | Distinguishes queue pressure from task logic bugs |
| low-signal summary block | source text quality below summary gate | `pipeline/summary_quality.py`, extracted text quality, segmentation state | Avoids chasing LLM prompts when source is insufficient |
| segmentation noisy/empty/failed | extraction artifacts or segmentation heuristics mismatch | `pipeline/agenda_resolver.py` facade plus focused `pipeline/agenda_resolver_*` modules, `pipeline/llm.py` segmentation paths, extraction output | Segmentation quality is upstream of summary quality |
| provider telemetry absent | worker scrape failure, Redis aggregate issue, or missing provider series | `pipeline/metrics.py`, `pipeline/metrics_provider_collector.py`, `pipeline/metrics_redis_backend.py`, soak metrics collector, worker exporter | Prevents false performance conclusions |

Why this exists:
- Ordered triage reduces mean-time-to-isolation by checking contract boundaries first.

## 10) How to Extend the Pipeline Safely

### Checklist for a new async generation stage
1. Add the protected route through `api/task_routes.py` and the appropriate focused `api/task_route_*` owner.
2. Add named dispatch and broker-error mapping in `api/task_dispatch.py`.
3. Register the Celery identity in the existing queue owner (`pipeline/tasks.py`,
   `pipeline/enrichment_tasks.py`, or `pipeline/semantic_tasks.py`) and keep
   operation logic in a focused owner module.
4. Add an exact route in `pipeline/celery_app.py` when the task belongs to a
   non-default queue.
5. Define deterministic write contract (which fields are written and when).
6. Ensure task lifecycle is observable via `GET /tasks/{task_id}`.
7. Add metrics and error mapping semantics.
8. Add tests for contract, retries/fallbacks, and stale/fresh behavior.
9. Update docs (`README.md`, this file, `docs/OPERATIONS.md`, and `ARCHITECTURE.md` when architectural contract changes).

### Why this exists
Most regressions come from partial stage additions (route without durable write semantics, or task without observability/tests).

## 11) Primary Implementation Map

Use these files as primary references:
- Batch orchestration: `pipeline/run_pipeline.py` facade plus `pipeline/run_pipeline_steps.py`, `pipeline/run_pipeline_onboarding.py`, `pipeline/run_pipeline_selectors.py`, `pipeline/run_pipeline_extraction.py`, and `pipeline/run_pipeline_parallel.py`
- Async orchestration: `pipeline/tasks.py` default-queue entrypoints plus
  focused `pipeline/task_*` operation owners, `pipeline/enrichment_tasks.py`
  for topic generation, and `pipeline/semantic_tasks.py` for embedding hydration
- Queue declarations and task routing: `pipeline/celery_app.py`
- API task routes: `api/task_routes.py` assembly plus focused
  `api/task_route_*` helpers
- API task lifecycle: `api/task_route_support.py` owns task-result translation
- API task dispatch: `api/task_dispatch.py` owns named Celery sends and broker
  failure mapping
- API app assembly: `api/main.py`
- Inference policy: `pipeline/llm.py` facade plus focused `pipeline/local_ai_*` helpers
- Agenda extraction: `pipeline/agenda_extraction.py` facade plus `pipeline/agenda_extraction_*` implementation modules
- Runtime agenda summaries: `pipeline/agenda_summary.py` facade plus `pipeline/agenda_summary_items.py`, `pipeline/agenda_summary_scaffold.py`, `pipeline/agenda_summary_prompting.py`, `pipeline/agenda_summary_rendering.py`, `pipeline/agenda_summary_counters.py`, and `pipeline/agenda_summary_pipeline.py`
- Agenda-summary maintenance: `pipeline/agenda_summary_fallback.py` routes maintenance requests; `pipeline/agenda_summary_contracts.py` and `pipeline/agenda_summary_inputs.py` own contracts and inputs; `pipeline/agenda_summary_batch.py` and `pipeline/non_agenda_summary_fallback.py` own deterministic writes; `pipeline/agenda_summary_side_effects.py` owns post-commit effects
- Provider contract and typed errors: `pipeline/inference_provider_contract.py`
- Provider transport: `pipeline/http_inference_provider.py` adapter plus
  focused `pipeline/http_inference_*` helpers and
  `pipeline/inprocess_inference_provider.py`
- Semantic retrieval: `semantic_service/main.py` route facade plus focused
  `semantic_service/*` helpers; `pipeline/semantic_backend_runtime.py` owns
  backend selection through the contract in `pipeline/semantic_backend_types.py`
- Extraction freshness/hash: `pipeline/extraction_service.py`, `pipeline/content_hash.py`
- Metrics: `pipeline/metrics.py` (facade), `pipeline/metrics_definitions.py`, `pipeline/metrics_provider_keys.py`, `pipeline/metrics_redis_backend.py`, `pipeline/metrics_provider_recorders.py`, `pipeline/metrics_provider_collector.py`, `pipeline/metrics_task_recorders.py`, `pipeline/metrics_celery_signals.py`, `pipeline/metrics_profile_events.py`
- Summary text runtime: `pipeline/text_generation.py` facade plus `pipeline/summary_text_formatting.py`, `pipeline/summary_text_prompting.py`, `pipeline/summary_source_quality.py`, `pipeline/summary_grounding.py`, and `pipeline/summary_backfill_*` helpers
- Vote extraction: `pipeline/vote_extractor.py` facade plus focused `pipeline/vote_extraction_*` helpers
- Laserfiche repair: `scripts/repair_san_mateo_laserfiche_backlog.py` facade plus focused `scripts/laserfiche_repair_*` helpers
- Operator profiling: `scripts/profile_pipeline.py` facade plus `scripts/profile_pipeline_*` and `scripts/operator_profile_*` helpers
- Runbook and troubleshooting: `docs/OPERATIONS.md`

## 12) Related Docs

- Architecture contracts: `ARCHITECTURE.md`
- Operations runbook: `docs/OPERATIONS.md`
- Performance and soak policy: `docs/PERFORMANCE.md`
- Feature sequencing/status: `ROADMAP.md`

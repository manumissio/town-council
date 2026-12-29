# Town Council

Search, inspect, and analyze local government meeting records from multiple cities.

This project ingests agendas/minutes, extracts text, indexes search content, and provides UI workflows for:
- Full-text search
- Structured agenda segmentation
- Local-AI summaries
- Topic tagging
- Roster-backed people records through the API

## Contents
- [Quickstart](#quickstart)
- [Access URLs](#access-urls)
- [Search Behavior](#search-behavior-meetings-vs-agenda-items)
- [Feature Flags](#feature-flags-quick-reference)
- [Runtime Modes](#runtime-modes)
- [GitHub Pages Demo](#github-pages-demo)
- [Troubleshooting](#common-troubleshooting-quick)
- [Documentation Map](#documentation-map)
- [Contributing](#contributing)
- [Support / Issues](#support--issues)
- [License](#license)

## Quickstart

### 1) Prerequisites
- Docker Desktop (Mac/Windows) or Docker Engine (Linux)
- `docker compose`

### 2) Start stack and initialize DB
```bash
test -f .env || cp .env.example .env
STARTUP_PURGE_DERIVED=false bash ./scripts/dev_up.sh
```

What `scripts/dev_up.sh` does:
- starts PostgreSQL and waits for it to accept connections
- runs the canonical database migration entrypoint
- bootstraps the shared local model volume
- starts the remaining Docker Compose stack (with `--build`)
- runs a small smoke check (`/health`)

The explicit override preserves saved text and derived records on restart.
Without it, the development overlay enables startup cleanup.

Local development may use the fake Meilisearch reader fallback. Any reachable
deployment must configure a scoped read `MEILI_SEARCH_KEY` for the API and
semantic service and replace the example master key; create and verify it with the
[scoped-key runbook](docs/OPERATIONS.md#meilisearch-reader-key-operations).

What it does *not* do:
- scrape any city data (no crawler runs)
- process/index documents (no `run_pipeline.py`)

Why the explicit model bootstrap exists:
- local model downloads no longer happen during Docker image builds
- rebuilds stay much faster, while model artifacts persist in a shared Docker volume
- if you skip the bootstrap step, the worker healthcheck will report the missing local Ollama model explicitly
- Python images are now split by role (`crawler`, `api`, `semantic`, `worker-live`, `worker-batch`), and semantic build work runs on its own `semantic-worker`, so targeted rebuilds only pay for the dependency family they actually use.
- `worker-live` serves the always-on Celery worker, extractor, monitor, and default `pipeline` path. `worker-batch` serves `enrichment-worker` plus the heavier batch enrichment and table/topic tooling.
- `pipeline` is now the core orchestration path. Heavy post-processing moved to `pipeline-batch`.
- `pipeline-batch`, `nlp`, `tables`, and `topics` are explicit batch tools, not part of the default stack. Run them with `docker compose run --rm pipeline-batch python run_batch_enrichment.py`, `docker compose run --rm nlp`, `docker compose run --rm tables`, `docker compose run --rm topics`, or opt into `--profile batch-tools`.
- If Docker builds fail with `no space left on device`, inspect Docker-managed storage first with `docker system df -v` or `bash ./scripts/docker_storage_report.sh`; large local data, search, and Ollama volumes can exhaust Docker Desktop storage before host disk space looks low.
- To verify the profile split itself, run `bash ./scripts/check_compose_profiles.sh`.
- Use `docker image prune -a` or `docker system prune` only as an explicit local cleanup step when you need to reclaim Docker storage.

Note on Full Text after restart:
If `STARTUP_PURGE_DERIVED=true`, extracted text is cleared from the DB on startup.
The checked-in base `docker-compose.yml` defaults this to `false`; `docker-compose.dev.yml` turns it on for dev convenience.
(`pipeline/config.py` also defaults to `false` unless env is explicitly set.)
The UI Full Text tab pulls canonical text from Postgres through the same-origin frontend proxy for `GET /catalog/{id}/content`, so it may show **Not extracted yet** until you click **Re-extract text** for that record.

### 2.5) Verify containers are using the latest image
This catches “stale image” problems early (for example, missing Python deps).

```bash
docker compose run --rm api python -c "import bs4; print('bs4', bs4.__version__)"
# The API can take a few seconds to boot. Retry a few times before assuming it's broken.
for i in {1..20}; do curl -fsS http://localhost:8000/health && break; sleep 1; done
```

### 3) Scrape a city
```bash
# Berkeley (native table crawler)
docker compose run --rm crawler scrapy crawl berkeley

# Cupertino (Legistar API crawler)
docker compose run --rm crawler scrapy crawl cupertino

# Sunnyvale (Legistar API crawler)
docker compose run --rm crawler scrapy crawl sunnyvale
```

### 4) Process + index
```bash
docker compose run --rm pipeline python run_pipeline.py
```

Optional batch tools:
```bash
docker compose run --rm pipeline-batch python run_batch_enrichment.py
docker compose run --rm nlp
docker compose run --rm tables
docker compose run --rm topics
```

### 5) Profile the pipeline
Use this when you want end-to-end evidence before tuning runtime behavior.

Fast diagnostic run:
```bash
PYTHONPATH=. .venv/bin/python scripts/profile_pipeline.py --mode triage
```

Notes:
- `triage` selection now happens inside the running Docker stack, so use it against the local compose environment instead of a host-only Python setup.
- `triage` and manifest-driven `baseline` runs are workload-only by default: they measure the selected catalog set and intentionally skip unrelated global prelude steps like staged download/promotion.
- if the report marks a run as `reduced-confidence`, inspect `summary.json` and `result.json` before comparing it to other runs.

Fresh-work diagnostic run:
```bash
MANIFEST=experiments/results/baseline_v2_fresh_pending.txt
test -s "$MANIFEST"
test ! -e "${MANIFEST%.txt}.json"
PYTHONPATH=. .venv/bin/python scripts/profile_pipeline.py --mode baseline --manifest "$MANIFEST" --diagnostic
```

Use this only after a fresh crawl, promotion, and scoped download have created
new pending catalogs, and stop before `run_pipeline.py`. The profiler disables
startup purge and clears onboarding filters inside its Docker commands. Do not
pass `--skip-batch`; the resulting evidence remains non-comparable.

Promotion-grade baseline capture uses only a tracked manifest and starts as
invalid. The terminal `run_manifest.json` becomes baseline-valid only after
the profiler verifies completed work, runtime identity, and required evidence.

Analyze an existing profiling run:
```bash
PYTHONPATH=. .venv/bin/python scripts/analyze_pipeline_profile.py --run-id <run_id>
```

Artifacts land under `experiments/results/profiling/<run_id>/` and include:
- `run_manifest.json`
- `spans.jsonl`
- `summary.json`
- `top_bottlenecks.md`

Interpretation:
- `triage` runs are diagnostic and optimized for speed.
- Baseline-valid runs use a pinned manifest and are the only profiling runs that should be compared directly over time; diagnostic baseline runs remain non-comparable.
- baseline diagnostics accept text manifests only and reject sibling `.json` replay packages before creating run artifacts.
- queue wait is tracked separately from task execution so the report can distinguish worker backlog from slow execution.
- default core and batch pipeline runs now keep search fresh with targeted per-catalog reindex hooks; use the manual reindex command below only when you changed indexing logic or need a repair rebuild.
- default snapshot backfills now run in-process on the hot path, so zero-work summary, agenda, entity, and organization phases do not pay Python subprocess startup tax.
- the script entrypoints for those backfills still exist as manual/operator tools; the pipeline just no longer shells into them by default.
- default pipeline maintenance backfills now use backlog-specific routing: agenda segmentation runs heuristic-first with a shorter maintenance timeout, and agenda summary hydration is deterministic-first while non-agenda summary hydration keeps the shorter maintenance timeout plus deterministic fallback on provider failure.
- default batch enrichment is delta-oriented: small entity snapshots stay
  in-process, while person data is synchronized separately from approved
  OfficeRecords rosters.
- entity enrichment is now freshness-aware like summaries/topics: unchanged rows can stay cached via `entities_source_hash`, and agenda-heavy documents send a smaller candidate slice into spaCy before the expensive NER pass.
- default batch topic modeling now hydrates only missing/stale topics via the single-catalog topic task, and table extraction is preflighted so zero-work runs skip the heavy Camelot subprocess entirely.

### Optional: Reindex Meilisearch only (no extraction/AI)
If you changed indexing logic (or want to refresh search results without re-running the full pipeline):
```bash
docker compose run --rm pipeline python reindex_only.py
```

## Access URLs
The base stack publishes only the UI and API. To publish local operator
interfaces for backing and monitoring services on `127.0.0.1`, start only
those services through the development overlay:

```bash
docker compose -f docker-compose.yml -f docker-compose.dev.yml up -d \
  postgres redis meilisearch prometheus grafana
```

Using the development overlay for the full stack also enables `STARTUP_PURGE_DERIVED=true`.

- UI: [http://localhost:3000](http://localhost:3000)
- API docs: [http://localhost:8000/docs](http://localhost:8000/docs)
- Meilisearch with the dev overlay: [http://localhost:7700](http://localhost:7700)
- Grafana with the dev overlay: [http://localhost:3001](http://localhost:3001)
- Prometheus with the dev overlay: [http://localhost:9090](http://localhost:9090)
- Static demo (GitHub Pages): [https://manumissio.github.io/town-council/](https://manumissio.github.io/town-council/)

## Search Behavior (Meetings vs Agenda Items)
Search results default to **meeting records only**. This avoids confusing “agenda item” hits that look like separate meetings.

The local app opens with recent indexed meetings, newest first, twenty at a time.
You can browse without typing or narrow the list using municipality, governing
body, and meeting-type filters. Reset returns to recent meetings. Live result
counts are estimates from the search index, not an audited corpus count.

While connecting, the app shows a loading message. A connection failure offers
retry and setup help; it does not mean your corpus is empty. An empty index shows
ingestion guidance. Starting services alone does not crawl or index records.
An empty filtered search instead offers reset. Semantic search is optional:
the control is unavailable when not configured, requires a query when enabled,
and reports service failures rather than silently switching to keyword search.

Full Text, AI Summary, and Structured Agenda describe stored content and its
processing state. “Not generated yet” does not mean no business exists.
Freshness labels describe source versions, not factual accuracy. Supported
generation actions use the server proxy and may take time; failures retain
cached content. Verify derived content against the original document.

For invented, read-only examples without a local corpus, follow the separate
[sample-preview instructions](docs/OPERATIONS.md#local-demo-preview). Samples
never activate automatically when the backend is unavailable.

If you want agenda items to appear as separate search hits, toggle **Agenda Items: On** in the UI (it sets `include_agenda_items=true` on `/search`).

## Sorting Search Results
The UI defaults to **Newest** first (date descending). Use the **Sort** pill to cycle:
- Newest
- Oldest
- Relevance (only with a query; blank browsing uses date ordering)

If sorting appears to have no effect, see the runbook section in [`docs/OPERATIONS.md`](docs/OPERATIONS.md) ("Diagnosing date sorting").

## Feature Flags (Quick Reference)
- `SEMANTIC_ENABLED` + `SEMANTIC_BACKEND=faiss|pgvector`:
  - enables semantic retrieval paths (`/search/semantic`, optional `/search?semantic=true`)
- `ENABLE_VOTE_EXTRACTION`:
  - enables async vote extraction (`POST /votes/{catalog_id}`)
- `FEATURE_TRENDS_DASHBOARD`:
  - enables trends endpoints and trends UI surfaces
  - lineage read endpoints remain available independently
- `LOCAL_AI_BACKEND=inprocess|http`:
  - switches LocalAI transport mode
- `LOCAL_AI_HTTP_API=ollama|openai_compat`:
  - selects the HTTP provider wire protocol
  - default remains `ollama`
- `LOCAL_AI_HTTP_PROFILE=conservative|balanced`:
  - selects HTTP inference runtime profile
- timeout overrides (optional):
  - `LOCAL_AI_HTTP_TIMEOUT_SEGMENT_SECONDS`
  - `LOCAL_AI_HTTP_TIMEOUT_SUMMARY_SECONDS`
  - `LOCAL_AI_HTTP_TIMEOUT_TOPICS_SECONDS`

Runtime profile commands:
```bash
# terminal 1
mlx_lm.server --model mlx-community/gemma-3-text-4b-it-4bit --host 127.0.0.1 --port 8080

# terminal 2
docker compose -f docker-compose.yml -f docker-compose.dev.yml up -d --build \
  postgres redis meilisearch tika semantic semantic-worker
STARTUP_PURGE_DERIVED=false docker compose --env-file .env --env-file env/profiles/m5_mlx_conservative.env \
  -f docker-compose.yml -f docker-compose.dev.yml up -d --build --no-deps \
  worker api pipeline frontend ingress
STARTUP_PURGE_DERIVED=false docker compose --env-file .env --env-file env/profiles/m5_conservative.env \
  -f docker-compose.yml -f docker-compose.dev.yml up -d --build \
  inference worker api pipeline frontend ingress
STARTUP_PURGE_DERIVED=false docker compose --env-file .env --env-file env/profiles/desktop_balanced.env \
  -f docker-compose.yml -f docker-compose.dev.yml up -d --build \
  inference worker api pipeline frontend ingress
```

Model policy:
- default/baseline: Docker/Ollama `gemma-3-270m-custom`
- preferred M5 Pro opt-in: MLX-LM `mlx-community/gemma-3-text-4b-it-4bit`
- diagnostic only: Ollama `gemma4:e2b`

M5 Pro MLX opt-in path:
- `env/profiles/m5_mlx_conservative.env` is the preferred first profile on an M5 Pro with 64GB memory
- `env/profiles/m5_mlx_balanced.env` is for follow-up throughput testing after conservative evidence is stable
- MLX runs on the Mac host; Docker services reach it through `http://host.docker.internal:8080`
- the Docker/Ollama profiles remain the reproducible baseline path

Notes:
- the default contributor workflow remains the Docker `inference` path
- retired host-Ollama and M1 profiles live under `archive/` as historical reference only

## Runtime Modes
- Local default:
  - required path for all contributors
  - all tracked defaults target local compose services
  - the default Docker Compose stack uses `LOCAL_AI_BACKEND=http` with a prefork worker (`WORKER_POOL=prefork`, `WORKER_CONCURRENCY=3`)
- Soak baseline mode:
  - use local baseline profile and keep run conditions consistent day-to-day
  - do not mix optional remote acceleration into baseline soak windows
- Optional personal remote acceleration:
  - explicit opt-in only
  - fail-fast when the remote inference target is unreachable
  - not required for contributors and not used by shared default commands

### Optional Personal Offload
- Use this only for personal development acceleration.
- Keep contributor setup local-first.
- Do not rely on silent fallback between remote and local inference modes.

Current compose default:
- The checked-in `docker-compose.yml` defaults to the HTTP inference backend (`LOCAL_AI_BACKEND=http`) and starts the worker as `prefork` with concurrency `3`.
- `LOCAL_AI_BACKEND=inprocess` remains supported, but it is an explicit alternative mode that should run with stricter worker settings (`WORKER_POOL=solo`, `WORKER_CONCURRENCY=1`).
- That is a local-first default because the HTTP inference service is part of the local Compose stack, not a required remote dependency.

For strategic priorities, runtime policy, and rollout evidence:
- [`ROADMAP.md`](ROADMAP.md) for the living roadmap: completed work, active priorities, next initiatives, deferred work, and candidate future interfaces
- [`docs/OPERATIONS.md`](docs/OPERATIONS.md)
- [`docs/PERFORMANCE.md`](docs/PERFORMANCE.md)
- [`docs/city-onboarding-status.md`](docs/city-onboarding-status.md)

City onboarding truth:
- use [`docs/OPERATIONS.md`](docs/OPERATIONS.md) for the runnable onboarding flow and artifact commands
- use [`docs/city-onboarding-status.md`](docs/city-onboarding-status.md) for current city-by-city rollout status and latest verified run IDs
- use [`city_metadata/city_rollout_registry.csv`](city_metadata/city_rollout_registry.csv) as the machine-readable source of rollout wave membership and enabled-city state

Canonical initiative names:
- Decision Integrity
- Hybrid Semantic Discovery
- Issue Threads Foundation
- Inference Decoupling & Throughput Stabilization
- City Coverage Expansion I/II
- Signal Intelligence
- Civic Alerts & Subscriptions

Diagnostic model-evaluation tooling:
- `scripts/setup_ollama_270m.sh`
- `scripts/run_ab_eval.sh`
- `scripts/collect_ab_results.py`
- `scripts/score_ab_results.py`

Use these scripts for local experiments only. Gemma 4 remains diagnostic or
opt-in until a separate model-policy decision changes the roadmap/runbook.

## Person Data Policy

Town Council publishes people and memberships only from a currently approved
Legistar OfficeRecords roster. Cities without an approved current roster
source fail closed: their municipal source documents remain searchable, but
people-facing derived data is not published. Document mentions, titles, and
fuzzy name matches do not create people or memberships.

The current meeting-search people projection and search-driven profile UI are
removed because event-to-body linkage is heuristic. Independently roster-backed
`/people` and `/person/{id}` APIs remain available. See
[`docs/DATA_GOVERNANCE.md`](docs/DATA_GOVERNANCE.md) for policy and
[`docs/OPERATIONS.md`](docs/OPERATIONS.md) for roster transition and recovery.

## GitHub Pages Demo

The Pages site is a static product demo powered by local JSON fixtures.

- No backend/API/DB required
- No write actions (summarize/segment/topics/extract/report)
- Intended for walkthroughs, not live production data

For local frontend work, use the Node.js version range declared in
[`frontend/package.json`](frontend/package.json). CI, demo builds, and the
frontend Docker image use a matching tested release.

Local demo build:
```bash
cd frontend
NEXT_PUBLIC_DEMO_MODE=true STATIC_EXPORT=true npm run build
npx serve out
```

## Common Troubleshooting (Quick)

- Protected write actions (`/summarize`, `/segment`, `/topics`, `/extract`) require `X-API-Key`.
- If Full Text looks missing after restart, check whether `STARTUP_PURGE_DERIVED=true` and re-extract.
- If sort order looks wrong, run the “Diagnosing date sorting” flow in `docs/OPERATIONS.md`.
- If Structured Agenda is empty, run segmentation first (`POST /segment/{catalog_id}`).
- If extracted text still shows chunked ALLCAPS heading artifacts, re-extract and review extraction tuning flags in `docs/OPERATIONS.md`.
- If Structured Agenda is too noisy (TOC/procedural/contact items), review `AGENDA_SEGMENTATION_MODE` and segmentation tuning in `docs/OPERATIONS.md`.
- If AI Summary looks like title regurgitation, re-run segmentation and summary for that catalog; agenda summaries now use a structured decision-brief scaffold with grounding/pruning and deterministic fallback.
- Large agendas may be partially summarized to stay within local model context limits; AI Summary discloses partial coverage in the `Unknowns` section.
- If table rows or subparts are showing as separate agenda items, re-run segmentation; hierarchy-aware parsing now keeps only top-level items and treats nested rows as child content.

For complete troubleshooting (auth, stale/blocked/not-generated states, startup purge, LocalAI tuning, and observability), use:
- [`docs/OPERATIONS.md`](docs/OPERATIONS.md)

## Documentation Map
- Start here for architecture intent and system boundaries: [`ARCHITECTURE.md`](ARCHITECTURE.md)
- Use the runnable operator procedures and troubleshooting guide: [`docs/OPERATIONS.md`](docs/OPERATIONS.md)
- Use the pipeline deep-dive for batch + async behavior details: [`docs/PIPELINE.md`](docs/PIPELINE.md)
- Use strategic roadmap status: [`ROADMAP.md`](ROADMAP.md)
- Use city rollout truth and latest onboarding evidence: [`docs/city-onboarding-status.md`](docs/city-onboarding-status.md)
- Use reproducibility and performance notes: [`docs/PERFORMANCE.md`](docs/PERFORMANCE.md)
- Use contributor guidance for new crawlers: [`docs/CONTRIBUTING_CITIES.md`](docs/CONTRIBUTING_CITIES.md)
- Use repo policy and collaboration constraints: [`AGENTS.md`](AGENTS.md)
- Use the threat model and hardening controls: [`SECURITY.md`](SECURITY.md)
- Use test boundaries and verification policy: [`docs/TESTING.MD`](docs/TESTING.MD)
- Use person-data minimization and correction policy: [`docs/DATA_GOVERNANCE.md`](docs/DATA_GOVERNANCE.md)

## Contributing
- Use [`AGENTS.md`](AGENTS.md) for repo workflow, policy, verification, and collaboration constraints.
- Use [`docs/CONTRIBUTING_CITIES.md`](docs/CONTRIBUTING_CITIES.md) when adding or updating city crawlers.
- Include changed behavior, risk, compatibility impact, and validation results in pull request summaries.
- Keep contributor workflows local-first and avoid silent remote inference fallback.

## Support / Issues
- Open bugs, feature requests, and documentation issues in [GitHub Issues](https://github.com/manumissio/town-council/issues).
- For operator troubleshooting, start with [`docs/OPERATIONS.md`](docs/OPERATIONS.md).
- For architecture or roadmap questions, use [`ARCHITECTURE.md`](ARCHITECTURE.md) and [`ROADMAP.md`](ROADMAP.md).

## Documentation Maintenance Checklist
Update docs when you change:
1. API routes or auth requirements (`api/main.py`)
2. Docker service/env wiring (`docker-compose.yml`)
3. Startup purge, stale/not-generated, or blocked-state behavior
4. Quickstart commands or required dependencies

## Project History
Originally led by @chooliu and @bstarling in 2017, with early work in the Data4Democracy ecosystem.
Historical provenance for Open Civic Data division-ID discussion is captured in [Data4Democracy issue #4](https://github.com/Data4Democracy/town-council/issues/4).
The project was modernized in 2026 to improve civic transparency through structured data and local-first AI workflows.

## License
MIT. See [`LICENSE`](LICENSE).

# Operations Runbook

Last updated: 2026-12-28

## Core workflow

Pipeline internals note:
- For an onboarding-oriented deep dive on batch + async pipeline behavior (including design rationale), see [`docs/PIPELINE.md`](docs/PIPELINE.md).

Path note:
- Set `REPO_ROOT` once to avoid machine-specific absolute paths in commands:
```bash
REPO_ROOT="<REPO_ROOT>"
cd "$REPO_ROOT"
```

### 1) Start stack
```bash
test -f .env || cp .env.example .env
STARTUP_PURGE_DERIVED=false bash ./scripts/dev_up.sh
```

After upgrading a stack created before T-SEC-1, recreate the affected services
once so their removed host bindings do not survive in existing containers:

```bash
docker compose -f docker-compose.yml -f docker-compose.dev.yml up -d --force-recreate \
  postgres redis meilisearch prometheus grafana
```

The base stack publishes only the API and Caddy ingress; Next.js stays
internal. For loopback-only access to backing and monitoring interfaces, start
only those services with the development overlay:

```bash
docker compose -f docker-compose.yml -f docker-compose.dev.yml up -d \
  postgres redis meilisearch prometheus grafana
```

Using the development overlay for the full stack also enables `STARTUP_PURGE_DERIVED=true`.
The explicit `STARTUP_PURGE_DERIVED=false` override above disables that cleanup
and preserves saved text and derived records when restarting an existing stack.

M5 Pro MLX opt-in path:
```bash
# terminal 1
mlx_lm.server --model mlx-community/gemma-3-text-4b-it-4bit --host 127.0.0.1 --port 8080

# terminal 2
docker compose -f docker-compose.yml -f docker-compose.dev.yml up -d --build \
  postgres redis meilisearch tika semantic semantic-worker
STARTUP_PURGE_DERIVED=false docker compose --env-file .env --env-file env/profiles/m5_mlx_conservative.env \
  -f docker-compose.yml -f docker-compose.dev.yml up -d --build --no-deps \
  worker api pipeline frontend ingress
docker compose exec -T worker python scripts/worker_healthcheck.py
```

What `scripts/dev_up.sh` does:
- starts PostgreSQL and waits for it to accept connections
- runs the canonical database migration entrypoint
- bootstraps the shared local model volume
- starts the remaining Docker Compose stack (with `--build`)
- runs a small smoke check (`/health`)

Public frontend traffic enters through Caddy on `http://localhost:3000`.
Next.js is internal-only in base Compose. Caddy replaces caller-supplied
`X-Forwarded-For`; the frontend validates one client IP and forwards it with
the server-side API key. The API limiter trusts that identity only when the
deployment key matches and otherwise uses the direct peer.

Verify the ingress contract after Docker or proxy changes:

```bash
STARTUP_PURGE_DERIVED=false docker compose -f docker-compose.yml -f docker-compose.dev.yml up -d --build \
  ingress frontend api
curl -fsS http://localhost:3000/
docker compose ps ingress frontend api
./scripts/verify_caddy_forwarded_for.sh
```

The final command sends a spoofed forwarding header through the pinned Caddy
image and fails unless Caddy replaces it with the direct client address.

What it does *not* do:
- scrape any city data (no crawler runs)
- process/index documents (no `run_pipeline.py`)

The default UI browses indexed meeting records, newest first, twenty per page.
It distinguishes connecting, unavailable (with retry), a successfully checked
empty index (with ingestion guidance), and no matches for a query or filter.
Use the ingestion workflow below for real records; do not enable startup purge
to repair an empty screen. Reset restores recent browsing. Disabled semantic
search is explained in the UI; an enabled but failing service reports an error.

### Database migrations and backups

#### Routine database backup and recovery

Create backups outside the repository. The archive can contain the complete
database, including governed person-level records, so keep it private and use
encrypted storage for any off-host copy. The command refuses overwrite,
creates the archive with owner-only permissions, and publishes it only after
`pg_restore --list` validates the custom-format output:

```bash
BACKUP_PATH="<BACKUP_PATH>/town_council_$(date -u +%Y%m%dT%H%M%SZ).dump"
bash ./scripts/backup_db.sh "$BACKUP_PATH"
```

PostgreSQL gives `pg_dump` one consistent snapshot while ordinary writes
continue. Still stop all writers before migration, destructive maintenance, or
a recovery backup whose exact application boundary matters.

Recommended cadence:

- back up daily while actively ingesting or curating records
- back up weekly when the local dataset is otherwise stable
- always take a fresh backup before schema migration or destructive maintenance
- retain enough daily and weekly copies to recover from corruption discovered
  after the latest run, and keep at least one encrypted copy outside the host
- periodically perform the disposable-database restore drill below; archive
  listing alone does not prove successful restoration

`STARTUP_PURGE_DERIVED=true` clears agenda items and derived catalog fields but
preserves source ingest records. That development convenience is not a backup:
the archive covers the complete PostgreSQL snapshot, including the system of
record and any derived rows present when the dump starts.

To validate an archive without touching the active database, restore into a
new, uniquely named database created from `template0`, inspect
`alembic_version` and representative row counts, then drop only that validation
database:

```bash
set -euo pipefail
BACKUP_PATH="<BACKUP_PATH>/town_council_restore_drill.dump"
docker compose -f docker-compose.yml -f docker-compose.dev.yml up -d postgres
POSTGRES_USER="$(docker compose exec -T postgres printenv POSTGRES_USER)"
RESTORE_DB="town_council_restore_check_$(.venv/bin/python -c \
  'import secrets; print(secrets.token_hex(8))')"
RESTORE_DB_CREATED=false

cleanup_restore_drill() {
  if [[ "$RESTORE_DB_CREATED" == "true" ]]; then
    docker compose exec -T postgres dropdb \
      -U "$POSTGRES_USER" --maintenance-db=postgres \
      --force --if-exists "$RESTORE_DB" >/dev/null
    RESTORE_DB_CREATED=false
  fi
}
trap cleanup_restore_drill EXIT

docker compose exec -T postgres pg_restore --list < "$BACKUP_PATH" >/dev/null
if docker compose exec -T postgres createdb \
  -U "$POSTGRES_USER" -T template0 "$RESTORE_DB"; then
  RESTORE_DB_CREATED=true
else
  exit 1
fi
docker compose exec -T postgres pg_restore \
  -U "$POSTGRES_USER" -d "$RESTORE_DB" \
  --exit-on-error --no-owner --no-privileges < "$BACKUP_PATH"
docker compose exec -T postgres psql \
  -U "$POSTGRES_USER" -d "$RESTORE_DB" \
  -c "select version_num from alembic_version;
      select 'catalog' as relation, count(*) from catalog
      union all
      select 'event' as relation, count(*) from event
      order by relation"
cleanup_restore_drill
trap - EXIT
```

Record the archive identifier, Alembic revision, and row counts as restore-drill
evidence. The high-entropy database name and ownership flag keep cleanup from
dropping the active database or a database the drill did not create.

Before full recovery or failed-schema rollback, select the exact Compose files
and project that own the currently deployed Redis volume. The default below is
the repository development stack. For a prebuilt deployment, replace it with
the deployment's project name and every current Compose file. Do not proceed
until `docker compose ps redis` identifies the Redis service used by the
deployment being recovered. Also stop schedulers and manual writers outside
that project before running this block:

```bash
set -euo pipefail
RECOVERY_COMPOSE=(docker compose -f docker-compose.yml -f docker-compose.dev.yml)
# Prebuilt example; replace the line above rather than running both:
# RECOVERY_COMPOSE=(docker compose -p "<CURRENT_DEPLOYMENT_PROJECT>" -f "<CURRENT_DEPLOYMENT_COMPOSE_FILE>")

"${RECOVERY_COMPOSE[@]}" stop
"${RECOVERY_COMPOSE[@]}" up --wait --wait-timeout 60 redis
"${RECOVERY_COMPOSE[@]}" exec -T redis sh -eu -c '
    export REDISCLI_AUTH="$REDIS_PASSWORD"
    redis-cli -e FLUSHDB SYNC >/dev/null
    redis-cli -e SAVE >/dev/null
    test "$(redis-cli -e --raw DBSIZE)" = 0
  '
```

`redis-cli -e` makes authentication and command errors fail the block.
Synchronous flush plus `SAVE` prevents an older persisted queue/cache snapshot
from returning after Redis restarts, and `DBSIZE=0` verifies database 0 before
recovery continues. The password is resolved by Compose into the Redis
container environment and is never expanded into the host command. This
intentionally discards pending Celery work and task results. Re-enqueue only
work that is still valid after PostgreSQL and search recovery have passed
verification.

The `/metadata` endpoint keeps a one-hour process-local snapshot. The supported
Compose service runs one API process. Custom multi-process deployments keep one
snapshot per process and may briefly serve different metadata after a refresh.

For full recovery, stop every Compose writer plus schedulers or manual commands
running outside this project. Validate the archive before dropping the target:

```bash
set -euo pipefail
BACKUP_PATH="<BACKUP_PATH>/town_council_recovery.dump"

docker compose -f docker-compose.yml -f docker-compose.dev.yml stop
docker compose -f docker-compose.yml -f docker-compose.dev.yml up -d postgres
POSTGRES_USER="$(docker compose exec -T postgres printenv POSTGRES_USER)"
POSTGRES_DB="$(docker compose exec -T postgres printenv POSTGRES_DB)"
docker compose exec -T postgres pg_restore --list < "$BACKUP_PATH" >/dev/null
docker compose exec -T postgres dropdb \
  -U "$POSTGRES_USER" --maintenance-db=postgres --force --if-exists "$POSTGRES_DB"
docker compose exec -T postgres createdb \
  -U "$POSTGRES_USER" -T template0 "$POSTGRES_DB"
docker compose exec -T postgres pg_restore \
  -U "$POSTGRES_USER" -d "$POSTGRES_DB" \
  --exit-on-error --no-owner --no-privileges < "$BACKUP_PATH"
STARTUP_PURGE_DERIVED=false docker compose \
  -f docker-compose.yml -f docker-compose.dev.yml run \
  --rm --build --no-deps pipeline python db_migrate.py
STARTUP_PURGE_DERIVED=false docker compose \
  -f docker-compose.yml -f docker-compose.dev.yml run \
  --rm --no-deps pipeline python /app/scripts/check_schema_parity.py
docker compose exec -T postgres psql \
  -U "$POSTGRES_USER" -d "$POSTGRES_DB" \
  -c "select 'catalog' as relation, count(*) from catalog
      union all
      select 'event' as relation, count(*) from event
      order by relation"
```

Confirm those counts against the expected recovery corpus or the latest
successful restore-drill record. Do not accept traffic yet. PostgreSQL is
authoritative, so replace any external search state that may be newer than the
restored snapshot:

```bash
set -euo pipefail
STARTUP_PURGE_DERIVED=false docker compose \
  -f docker-compose.yml -f docker-compose.dev.yml up -d postgres redis meilisearch
STARTUP_PURGE_DERIVED=false docker compose \
  -f docker-compose.yml -f docker-compose.dev.yml run \
  --rm --no-deps pipeline python reindex_only.py --replace-all

# Required when SEMANTIC_BACKEND=faiss; pgvector state is inside the backup.
docker compose -f docker-compose.yml -f docker-compose.dev.yml run \
  --rm --build --no-deps semantic python ../pipeline/reindex_semantic.py
```

`--replace-all` bounds every Meilisearch HTTP request at 30 seconds and uses
separate five-minute waits for deletion and rebuild-queue completion. It then
verifies the index settings and compares the indexed document count with the
restored PostgreSQL corpus. Any deletion failure, request or queue timeout,
settings mismatch, or count mismatch blocks restart. After schema parity,
row-count inspection, and required search rebuilds pass, restart without the
development purge:

```bash
STARTUP_PURGE_DERIVED=false docker compose \
  -f docker-compose.yml -f docker-compose.dev.yml up -d --build
```

The runbook provides cadence and recovery controls, but it does not configure a
scheduler or prove an off-host copy exists. Keep the `SECURITY.md` backup
checklist open until the operator has configured and tested those controls.

#### Schema migration workflow

`pipeline/db_migrate.py` is the only supported schema entrypoint. It handles
fresh databases, guarded adoption of unversioned databases through the frozen
v10 history, and upgrades to the current Alembic head. `db_init.py` remains a
compatibility command that delegates to the same implementation. Seeding and
promotion do not create tables; run migration first.

Before migrating an existing database, stop every writer and create a verified
PostgreSQL backup:

```bash
BACKUP_PATH="<BACKUP_PATH>/town_council_pre_migration.dump"

docker compose -f docker-compose.yml -f docker-compose.dev.yml stop
docker compose -f docker-compose.yml -f docker-compose.dev.yml up -d postgres
bash ./scripts/backup_db.sh "$BACKUP_PATH"
docker compose -f docker-compose.yml -f docker-compose.dev.yml run \
  --rm --build --no-deps pipeline python db_migrate.py
```

Migration lock conflicts, legacy migration errors, and schema-parity failures
exit nonzero without stamping the database. Do not run an unguarded
`alembic stamp`. The baseline is the downgrade floor; restore the verified
backup instead of attempting to downgrade below it.

Revision `0002_roster_gated_people` establishes a newer governance floor. Its
downgrade fails before DDL because restoring document-derived people fields
could re-enable prohibited publication.

Verify the migrated database against the current Alembic head:

```bash
docker compose -f docker-compose.yml -f docker-compose.dev.yml run \
  --rm --no-deps pipeline python /app/scripts/check_schema_parity.py
```

The command must print `Schema parity: PASS`. Any reported object difference
blocks writer restart until the migration or unexpected schema drift is
resolved.

Unversioned adoption logs `retired_catalog_vector_count`. A nonzero value
means frozen v8 removed derived vectors from the retired `catalog` column.
After the semantic worker is healthy, re-enqueue embeddings for catalogs with
summaries:

```bash
docker compose -f docker-compose.yml -f docker-compose.dev.yml run \
  --rm --no-deps pipeline python - <<'PY'
from sqlalchemy import select
from sqlalchemy.orm import Session

from pipeline.models import Catalog, db_connect
from pipeline.summary_backfill_dispatch import enqueue_embed_catalogs

EMBEDDING_DISPATCH_BATCH_SIZE = 500

engine = db_connect()
try:
    with Session(engine) as session:
        last_catalog_id = 0
        while True:
            catalog_ids = list(
                session.scalars(
                    select(Catalog.id)
                    .where(
                        Catalog.summary.is_not(None),
                        Catalog.id > last_catalog_id,
                    )
                    .order_by(Catalog.id)
                    .limit(EMBEDDING_DISPATCH_BATCH_SIZE)
                )
            )
            if not catalog_ids:
                break
            print(enqueue_embed_catalogs(catalog_ids))
            last_catalog_id = catalog_ids[-1]
finally:
    engine.dispose()
PY
```

Confirm `embed_dispatch_failed=0`, then monitor the semantic worker until the
queued tasks finish. Embeddings are derived data; the migration transaction
preserves source catalog, document, event, agenda, and civic records.

##### Roll back a failed schema release

Run the Redis recovery preflight above from the currently deployed
control-plane checkout before selecting any rollback release. Keep all writers
stopped afterward. Choose one rollback procedure and use it for every
application command.

**Checkout-based rollback.** Select the exact application release that was
active when the pre-migration backup was created **before running `db_migrate.py`
or schema parity against the restored database**. Initialize strict mode,
select the release, and build every rollback application image as one block:

```bash
set -euo pipefail
ROLLBACK_REF="<PREVIOUS_RELEASE_REF>"
git switch --detach "$ROLLBACK_REF"
ROLLBACK_COMPOSE_FILES=(-f docker-compose.yml -f docker-compose.dev.yml)
docker compose "${ROLLBACK_COMPOSE_FILES[@]}" build
```

Follow the full recovery procedure through schema parity and the PostgreSQL
row-count check, but skip its external-search block and final restart. Its
`--build` migration command now builds the selected rollback checkout. Keep
`ROLLBACK_COMPOSE_FILES` for the shared search-recovery block below.

**Prebuilt-image rollback.** The checked-in Compose files are not an
image-only rollback interface: they include local build definitions and source
bind mounts. Use a deployment-specific Compose file that pins every Town
Council application service to an immutable previous-release image and does
not mount the current checkout. Perform archive validation and database
replacement through that file, then run migration and schema parity without
rebuilding images:

```bash
set -euo pipefail
ROLLBACK_COMPOSE_FILE="<ROLLBACK_COMPOSE_FILE>"
ROLLBACK_COMPOSE_FILES=(-f "$ROLLBACK_COMPOSE_FILE")

STARTUP_PURGE_DERIVED=false docker compose "${ROLLBACK_COMPOSE_FILES[@]}" run \
  --rm --no-deps pipeline python db_migrate.py
STARTUP_PURGE_DERIVED=false docker compose "${ROLLBACK_COMPOSE_FILES[@]}" run \
  --rm --no-deps pipeline python /app/scripts/check_schema_parity.py
```

The release being rolled back may predate replacement reindex mode. For either
rollback procedure, keep `ROLLBACK_COMPOSE_FILES` in the same Bash session and
use this release-independent HTTP step to create or clear the `documents`
index. It uses only the rollback image's Python standard library, then the
rollback release's existing additive reindex command:

```bash
set -euo pipefail
STARTUP_PURGE_DERIVED=false docker compose "${ROLLBACK_COMPOSE_FILES[@]}" up \
  -d postgres redis meilisearch
MEILI_RECOVERY_TASK_UID="$(
  STARTUP_PURGE_DERIVED=false docker compose "${ROLLBACK_COMPOSE_FILES[@]}" run \
    -T --rm --no-deps pipeline python - <<'PY'
import json
import os
import time
from urllib.error import HTTPError
from urllib.request import Request, urlopen

HTTP_TIMEOUT_SECONDS = 30
TASK_TIMEOUT_SECONDS = 300
TASK_POLL_SECONDS = 1
MEILI_HOST = os.environ["MEILI_HOST"].rstrip("/")
MEILI_KEY = os.environ["MEILI_MASTER_KEY"]


def request_json(method, path, payload=None, *, allow_not_found=False):
    request_body = None if payload is None else json.dumps(payload).encode()
    request = Request(
        f"{MEILI_HOST}{path}",
        data=request_body,
        headers={
            "Authorization": f"Bearer {MEILI_KEY}",
            "Content-Type": "application/json",
        },
        method=method,
    )
    try:
        with urlopen(request, timeout=HTTP_TIMEOUT_SECONDS) as response:
            return json.load(response)
    except HTTPError as error:
        if allow_not_found and error.code == 404:
            return None
        raise


def wait_for_task(task_uid):
    deadline = time.monotonic() + TASK_TIMEOUT_SECONDS
    while time.monotonic() < deadline:
        task = request_json("GET", f"/tasks/{task_uid}")
        if task["status"] == "succeeded":
            return
        if task["status"] in {"failed", "canceled"}:
            raise RuntimeError(json.dumps(task, sort_keys=True))
        time.sleep(TASK_POLL_SECONDS)
    raise TimeoutError(f"Meilisearch task {task_uid} exceeded recovery timeout")


index = request_json("GET", "/indexes/documents", allow_not_found=True)
if index is None:
    task = request_json(
        "POST",
        "/indexes",
        {"uid": "documents", "primaryKey": "id"},
    )
else:
    task = request_json("DELETE", "/indexes/documents/documents")
task_uid = task["taskUid"]
wait_for_task(task_uid)
print(task_uid)
PY
)"
test -n "$MEILI_RECOVERY_TASK_UID"

POSTGRES_USER="$(
  docker compose "${ROLLBACK_COMPOSE_FILES[@]}" exec -T postgres \
    printenv POSTGRES_USER
)"
POSTGRES_DB="$(
  docker compose "${ROLLBACK_COMPOSE_FILES[@]}" exec -T postgres \
    printenv POSTGRES_DB
)"
EXPECTED_SEARCH_RECORDS="$(
  docker compose "${ROLLBACK_COMPOSE_FILES[@]}" exec -T postgres psql \
    -U "$POSTGRES_USER" -d "$POSTGRES_DB" -At -c "
      select
        (select count(*)
         from document d
         join catalog c on c.id = d.catalog_id
         join event e on e.id = d.event_id
         join place p on p.id = d.place_id
         where c.content is not null and c.content <> '')
        +
        (select count(*)
         from agenda_item ai
         join event e on e.id = ai.event_id
         join place p on p.id = e.place_id);
    "
)"
STARTUP_PURGE_DERIVED=false docker compose "${ROLLBACK_COMPOSE_FILES[@]}" run \
  --rm --no-deps pipeline python reindex_only.py
STARTUP_PURGE_DERIVED=false docker compose "${ROLLBACK_COMPOSE_FILES[@]}" run \
  --rm --no-deps \
  -e MEILI_RECOVERY_TASK_UID="$MEILI_RECOVERY_TASK_UID" \
  -e EXPECTED_SEARCH_RECORDS="$EXPECTED_SEARCH_RECORDS" \
  pipeline python - <<'PY'
import json
import os
import time
from urllib.request import Request, urlopen

HTTP_TIMEOUT_SECONDS = 30
TASK_TIMEOUT_SECONDS = 300
TASK_POLL_SECONDS = 1
MEILI_HOST = os.environ["MEILI_HOST"].rstrip("/")
MEILI_KEY = os.environ["MEILI_MASTER_KEY"]
FIRST_REINDEX_TASK_UID = int(os.environ["MEILI_RECOVERY_TASK_UID"]) + 1
EXPECTED_SEARCH_RECORDS = int(os.environ["EXPECTED_SEARCH_RECORDS"])


def task_allows_rollback_reindex(task):
    return task["status"] == "succeeded" or (
        task["status"] == "failed"
        and task["type"] == "indexCreation"
        and task["error"]["code"] == "index_already_exists"
    )


def request_json(method, path):
    request = Request(
        f"{MEILI_HOST}{path}",
        headers={"Authorization": f"Bearer {MEILI_KEY}"},
        method=method,
    )
    with urlopen(request, timeout=HTTP_TIMEOUT_SECONDS) as response:
        return json.load(response)


barrier = request_json(
    "DELETE",
    "/indexes/documents/documents/__town_council_recovery_barrier__",
)
barrier_task_uid = int(barrier["taskUid"])
deadline = time.monotonic() + TASK_TIMEOUT_SECONDS
while time.monotonic() < deadline:
    pending = False
    for task_uid in range(FIRST_REINDEX_TASK_UID, barrier_task_uid + 1):
        task = request_json("GET", f"/tasks/{task_uid}")
        if task_allows_rollback_reindex(task):
            continue
        if task["status"] in {"failed", "canceled"}:
            raise RuntimeError(json.dumps(task, sort_keys=True))
        pending = True
    if not pending:
        break
    time.sleep(TASK_POLL_SECONDS)
else:
    raise TimeoutError("Meilisearch rollback reindex exceeded recovery timeout")

stats = request_json("GET", "/indexes/documents/stats")
actual_search_records = int(stats["numberOfDocuments"])
if actual_search_records != EXPECTED_SEARCH_RECORDS:
    raise RuntimeError(
        "Meilisearch rollback count mismatch "
        f"expected={EXPECTED_SEARCH_RECORDS} actual={actual_search_records}"
    )
print("Meilisearch rollback reindex completed")
PY

# Required when SEMANTIC_BACKEND=faiss; pgvector state is inside the backup.
docker compose "${ROLLBACK_COMPOSE_FILES[@]}" run \
  --rm --no-deps semantic python ../pipeline/reindex_semantic.py
STARTUP_PURGE_DERIVED=false docker compose "${ROLLBACK_COMPOSE_FILES[@]}" up -d
```

Do not run `db_migrate.py` from the failed release: it would upgrade the
restored backup to the schema being rolled back. Restart only the previous
application release after every recovery check passes.

#### Historical timezone migration v10

Run v10 before restarting application writers after deploying the coordinated
T-TIME-1 + T-TIME-2 release. The conversion takes PostgreSQL table locks and
interprets existing naive wall-clock values as UTC, so use a maintenance
window.

Preflight:

```bash
BACKUP_PATH="<BACKUP_PATH>/town_council_pre_v10.dump"

docker compose exec -T postgres psql -U town_council -d town_council_db \
  -c "show timezone"
docker compose exec -T postgres psql -U town_council -d town_council_db \
  -c "select table_name, column_name, data_type, column_default
      from information_schema.columns
      where table_schema = 'public' and data_type like 'timestamp%'
      order by table_name, ordinal_position"
docker compose exec -T postgres psql -U town_council -d town_council_db \
  -c "select id, created_at, uploaded_at, extraction_attempted_at
      from catalog
      where created_at is not null
      order by id desc
      limit 20"
```

Confirm the sampled catalog timestamps represent UTC wall-clock time before
continuing. Stop if historical writers used another timezone. Current server
timezone alone does not prove historical rows are UTC.

Apply and verify:

Stop any schedulers, manual scripts, or workers outside this Compose project
before running these commands; `docker compose stop` cannot quiesce them.

```bash
docker compose -f docker-compose.yml -f docker-compose.dev.yml stop
docker compose -f docker-compose.yml -f docker-compose.dev.yml up -d postgres
bash ./scripts/backup_db.sh "$BACKUP_PATH"
docker compose -f docker-compose.yml -f docker-compose.dev.yml run \
  --rm --no-deps pipeline python db_migrate.py
docker compose exec -T postgres psql -U town_council -d town_council_db \
  -c "select table_name, column_name, data_type, column_default
      from information_schema.columns
      where table_schema = 'public' and data_type like 'timestamp%'
      order by table_name, ordinal_position"
STARTUP_PURGE_DERIVED=false docker compose -f docker-compose.yml -f docker-compose.dev.yml up -d --build
```

Every migrated timestamp must report `timestamp with time zone`. Generated
timestamps have a `now()` default; lifecycle-attempt timestamps intentionally
have no default so null continues to mean not attempted.

Rollback uses the failed-schema-release procedure above and the verified
preflight backup. Keep all writers stopped, select the previous application
release first, restore the backup, then repeat the timestamp-column query
before restarting that previous release.

Do not reverse-convert a database that accepted post-migration writes. Restore
the backup through the rollback release instead.

#### T-GOV-2A roster-gate transition

People publication is authorized only by current
`city_metadata/city_rollout_registry.csv` roster fields and validated Legistar
OfficeRecords. City enablement alone is not authorization. Cities without a
current approved roster source fail closed.

Roster synchronization has two distinct source outcomes:

- a structurally valid empty OfficeRecords response is authoritative and
  clears the approved governing body's roster;
- a timeout, transport failure, malformed payload, missing body, or ambiguous
  body preserves the last verified database snapshot and fails the sync;
- registry revocation is current policy, so it depublishes stored records even
  when the last verified snapshot remains in PostgreSQL. Revocations commit
  before unrelated authorized-source fetches, so another city's provider
  outage cannot roll them back.
- a successful governing-body change depublishes the superseded body's roster
  in the same transaction as the replacement roster.

The current meeting-search index settings, response contract, and frontend
contain no people projection. Current event-to-governing-body linkage is
heuristic and cannot authorize meeting-specific person publication.
Roster-backed people APIs remain separate. A deployment containing this
deletion must run the replacement reindex below while readers and writers are
stopped; otherwise pre-transition Meilisearch documents may retain retired
fields.

Use one maintenance window for the transition. Stop every writer, verify the
backup, confirm the dry-run and apply inventories are identical, migrate,
check schema parity, synchronize approved rosters, replace the complete search
index, and only then restart:

```bash
set -euo pipefail
BACKUP_PATH="<BACKUP_PATH>/town_council_pre_roster_gate.dump"
ROSTER_COMPOSE=(docker compose -f docker-compose.yml -f docker-compose.dev.yml)

"${ROSTER_COMPOSE[@]}" stop \
  api crawler pipeline pipeline-batch extractor worker enrichment-worker \
  semantic semantic-worker nlp tables topics
"${ROSTER_COMPOSE[@]}" up -d postgres

bash ./scripts/backup_db.sh "$BACKUP_PATH"
"${ROSTER_COMPOSE[@]}" exec -T postgres \
  pg_restore --list < "$BACKUP_PATH" >/dev/null

DRY_RUN_INVENTORY="$(
  "${ROSTER_COMPOSE[@]}" run --rm --build --no-deps pipeline \
    python /app/scripts/remediate_legacy_people.py
)"
APPLY_INVENTORY="$(
  "${ROSTER_COMPOSE[@]}" run --rm --no-deps pipeline \
    python /app/scripts/remediate_legacy_people.py --apply
)"
inventory_counts() {
  python -c '
import json
import sys
fields = ("catalogs_with_person_entities", "memberships", "people")
inventory = json.load(sys.stdin)
print(json.dumps({field: inventory[field] for field in fields}, sort_keys=True))
'
}
DRY_RUN_COUNTS="$(printf '%s\n' "$DRY_RUN_INVENTORY" | inventory_counts)"
APPLY_COUNTS="$(printf '%s\n' "$APPLY_INVENTORY" | inventory_counts)"
test "$DRY_RUN_COUNTS" = "$APPLY_COUNTS"
printf '%s\n' "$APPLY_INVENTORY"

"${ROSTER_COMPOSE[@]}" run --rm --no-deps pipeline python db_migrate.py
"${ROSTER_COMPOSE[@]}" run --rm --no-deps pipeline \
  python /app/scripts/check_schema_parity.py

"${ROSTER_COMPOSE[@]}" run --rm --no-deps pipeline \
  python /app/scripts/sync_rosters.py --dry-run
"${ROSTER_COMPOSE[@]}" run --rm --no-deps pipeline \
  python /app/scripts/sync_rosters.py --apply

"${ROSTER_COMPOSE[@]}" up -d postgres redis meilisearch
"${ROSTER_COMPOSE[@]}" run --rm --no-deps pipeline \
  python reindex_only.py --replace-all
STARTUP_PURGE_DERIVED=false "${ROSTER_COMPOSE[@]}" up -d --build
```

The dry-run/apply inventory equality check proves the destructive command
acted on exactly the reviewed legacy set. Any difference, migration failure,
schema difference, roster failure, or reindex failure blocks restart.

Rollback is roll-forward. Do not restart an old release against the serving
database because it can re-derive prohibited people. If recovery cannot finish,
publish a current-code registry revision with all roster approvals cleared,
run `sync_rosters.py --apply`, perform another `reindex_only.py --replace-all`,
and keep people publication disabled until authoritative roster recovery
succeeds. A pre-transition backup or old release may be restored only in an
isolated forensic environment; source documents are unchanged.

Why the explicit model bootstrap exists:
- local model downloads no longer happen during Docker image builds
- rebuilds stay faster because large model artifacts are stored in the shared `models_data` volume instead
- if you skip the bootstrap step, the worker healthcheck reports the missing local Ollama model explicitly
- Python images are split by role (`crawler`, `api`, `semantic`, `worker-live`, `worker-batch`), and semantic build tasks now run on a dedicated `semantic-worker`, so targeted rebuilds no longer drag the full worker dependency stack into every service.
- `worker-live` now backs the always-on Celery worker, extractor, monitor, and default `pipeline` path.
- `worker-batch` now backs `enrichment-worker`, `pipeline-batch`, and the heavier batch/table/topic services.
- `pipeline-batch`, `nlp`, `tables`, and `topics` are profile-gated batch tools. Prefer `docker compose run --rm pipeline-batch python run_batch_enrichment.py`, `docker compose run --rm nlp`, `docker compose run --rm tables`, and `docker compose run --rm topics` unless you intentionally want `--profile batch-tools`.
- For the measured before/after image-size and build-time results behind those changes, see `docs/PERFORMANCE.md`.
- If a local rebuild fails with `no space left on device`, check Docker-managed storage first with `docker system df -v` or `bash ./scripts/docker_storage_report.sh`; large local data, Meilisearch, and Ollama volumes can exhaust Docker Desktop storage before host disk space appears constrained.
- Use `bash ./scripts/check_compose_profiles.sh` to confirm the default stack excludes batch-only services while the `batch-tools` profile still exposes them.
- Use `docker image prune -a` or `docker system prune` only as an explicit local cleanup step when you need to reclaim Docker storage.

### 1.5) Verify containers are using the latest image
This catches “stale image” problems early (for example, missing Python deps).

```bash
docker compose run --rm api python -c "import bs4; print('bs4', bs4.__version__)"
# The API can take a few seconds to boot. Retry a few times before assuming it's broken.
for i in {1..20}; do curl -fsS http://localhost:8000/health && break; sleep 1; done
```

### 1.55) Rebuild model artifacts only when needed
Use this when the shared model volume is empty, after pruning Docker volumes, or after intentionally rotating the local model cache.

```bash
bash ./scripts/bootstrap_local_models.sh
```

### 1.56) Retired host-Ollama path
The host-Ollama 270M helper path is retired from active operator workflows.
Historical scripts and profiles remain under `archive/` only.

Use Docker/Ollama for reproducible baseline runs, or M5 MLX for the preferred
M5 Pro opt-in path.

### 1.6) Verify stack health contracts
Use this after starting the local stack with the base-plus-development Compose
files and before running onboarding or soak flows.

```bash
docker ps --format '{{.Names}} {{.Status}}'
docker compose logs --tail=120 tika
docker compose logs --tail=120 worker
docker compose logs --tail=120 frontend
docker compose exec -T postgres psql -U town_council -d town_council_db -c "SELECT datname, datcollversion, pg_database_collation_actual_version(oid) AS actual_collversion FROM pg_database WHERE datname = current_database();"
```

Expected signals:
- `tika` should become `healthy` via an in-container `wget` probe to `127.0.0.1:9998/tika`.
- `worker` should become `healthy` only after its metrics listener is up and its Redis/Postgres dependencies are reachable.
- `semantic-worker` should become `healthy` only after its broker/database probes pass, `semantic.embed_catalog` is registered, and the semantic runtime/artifact directory checks succeed.
- `enrichment-worker` should become `healthy` only after its broker/database probes pass, `enrichment.generate_topics` is registered, and the batch NLP/topic runtime imports succeed.
- `frontend` should become `healthy` via an in-container `wget` probe to `127.0.0.1:3000/`.
- If the Postgres query reports mismatched collation versions, treat that as operator maintenance debt before long validation runs.

### 2) Scrape
```bash
docker compose run --rm crawler scrapy crawl berkeley
docker compose run --rm crawler scrapy crawl cupertino
```

For scoped historical recovery, crawlers accept `-a disable_delta=true` to bypass
the normal DB anchor for that one run:
```bash
docker compose run --rm crawler scrapy crawl sunnyvale -a disable_delta=true
docker compose run --rm crawler scrapy crawl hayward -a disable_delta=true
```
Use this only for validate-before-promote backfills; normal recurring crawls should
continue to rely on delta mode.

### 3) Process
```bash
docker compose run --rm pipeline python run_pipeline.py
```

Batch-only helpers:
```bash
docker compose run --rm pipeline-batch python run_batch_enrichment.py
docker compose run --rm nlp
docker compose run --rm tables
docker compose run --rm topics
```

Batch runtime notes:
- default core generation backfills now invoke agenda segmentation and summary hydration in-process; `scripts/backfill_agenda_segmentation.py` and `scripts/backfill_summaries.py` remain manual entrypoints
- default batch enrichment invokes entity and organization backlog runners in-process; `backfill_entities.py` and `backfill_orgs.py` remain direct operator tools
- entity backfill now reports `changed_catalogs`, `execution_mode`, and `chunks`; small snapshots use an in-process fast path instead of spawning a process pool
- entity backfill now tracks freshness with `entities_source_hash`; rows are eligible when entities are missing or stale relative to `content_hash`
- entity backfill now reports `ner_processed`, `ner_skipped_low_signal`, `freshness_advanced`, and `candidate_slice_fallback_prefix`
- person extraction and document-derived person linking are not batch enrichment stages; run the explicit roster synchronization procedure when authoritative OfficeRecords change
- agenda summaries now use structured-input freshness: deterministic agenda summaries store `summary_source_hash = agenda_items_hash`, while empty-segmented agenda summaries and non-agenda summaries key freshness to `content_hash`
- `agenda_items_hash` is maintained when agenda rows are persisted and lets summary hydration skip already-fresh agenda summaries instead of rebuilding them every run
- default `run_batch_enrichment.py` now snapshots eligible topic/table work before invoking heavy steps
- topic modeling only hydrates catalogs whose topics are missing or stale relative to `content_hash`
- table extraction skips the Camelot subprocess entirely when there are no eligible catalogs

### Maintenance hydrate helper for repaired agenda PDFs
- `scripts/hydrate_repaired_city_catalogs.py` is the maintenance helper for repaired city-scoped `agenda` catalogs that still need extract -> segment -> summarize work.
- By default it selects repaired agenda catalogs by city scope and repair state, not by one historical URL family.
- Use `--url-substring ...` only when you intentionally want to narrow a run to one recovered source shape such as `ElectronicFile.aspx`.
- `--segment-mode maintenance` keeps normal pipeline defaults untouched, but lets the helper skip LLM-first agenda extraction when the extracted text is already structured enough for the deterministic parser.
- maintenance summary routing is now deterministic-first for agenda catalogs that already have structured agenda items; non-agenda summaries still use the LLM-backed path and only fall back deterministically on provider failures when `--summary-fallback-mode deterministic` is set.
- Prefer this helper when a city recovery added agenda PDFs that never entered extraction; keep `scripts/staged_hydrate_cities.py` for city-wide unresolved backlog reduction.
- Watch these counters in helper output when tuning repaired batches:
  - segmentation: `llm_attempted`, `llm_skipped_heuristic_first`, `heuristic_complete`, `llm_timeout_then_fallback`
  - summary: `changed_catalogs`, `agenda_deterministic_complete`, `llm_complete`, `deterministic_fallback_complete`, `reindexed`, `reindex_failed`, `embed_enqueued`, `embed_dispatch_failed`, `error`
- Example maintenance run:
```bash
docker compose run --rm pipeline python scripts/hydrate_repaired_city_catalogs.py \
  --city hayward \
  --limit 25 \
  --progress-every 5 \
  --extract-workers 4 \
  --segment-workers 1 \
  --segment-mode maintenance \
  --agenda-timeout-seconds 20 \
  --summary-timeout-seconds 90 \
  --summary-fallback-mode deterministic
```
- Example narrowed run for one recovered URL family:
```bash
docker compose run --rm pipeline python scripts/hydrate_repaired_city_catalogs.py \
  --city san_mateo \
  --url-substring ElectronicFile.aspx \
  --limit 25 \
  --progress-every 5 \
  --extract-workers 4 \
  --segment-workers 1 \
  --segment-mode maintenance \
  --agenda-timeout-seconds 20 \
  --summary-timeout-seconds 90 \
  --summary-fallback-mode deterministic
```
- Maintenance run status artifacts:
- `scripts/hydrate_repaired_city_catalogs.py` and `scripts/backfill_summaries.py` persist local run status under `experiments/results/maintenance/<tool>/<run_id>/`
  - artifact meanings:
    - `run_manifest.json`: startup metadata and summarized arguments
    - `heartbeat.json`: latest known stage, counts snapshot, and update timestamp
    - `events.jsonl`: append-only stage transitions and periodic progress checkpoints
    - `result.json`: terminal success/failure payload with elapsed time
  - use these artifacts when a long-running maintenance job keeps working after the original terminal session detaches or when stdout alone is ambiguous
- quick inspection:
```bash
find experiments/results/maintenance -maxdepth 4 -type f | sort
```

### Baseline profile guardrail
- `baseline_representative_v1` is immutable historical evidence from the
  retired document-derived person pipeline. It is non-comparable with current
  runs and must not be used as a regression or promotion gate.
- Use `baseline_representative_v2` for post-roster-gate captures. Its checked-in
  expectation references baseline-valid run
  `pipeline_profile_baseline_v2_snapshot_a3_20260813`. Run
  `pipeline_profile_baseline_v2_snapshot_b_20260813` reproduced the same
  initial eligibility and stable counters.
- The compare flow guards:
  - total elapsed time
  - top bottleneck phase durations
  - stable workload-shape counters from `commands.log`
- Counter drift is treated more strictly than timing drift; reduced-confidence runs are reported as non-comparable rather than clean passes.
- Inspect `phase_eligibility` rows in `spans.jsonl` when checking whether a
  synchronous backlog phase reduced its eligible set. Most phases identify
  catalogs; organization backfill identifies place and event obligations.
  Successful phases record paired `before` and `after` rows, including paired
  empty rows for zero-work phases. A missing `after` row is incomplete
  evidence, not a zero remainder. These rows participate in terminal baseline
  validation but do not change timing rankings. Post-phase eligibility
  selection runs after the measured phase closes so evidence collection does
  not inflate that phase's duration.
- Inspect freshly downloaded pending work as a non-promotional diagnostic:
```bash
MANIFEST=experiments/results/baseline_v2_fresh_pending.txt
test -s "$MANIFEST"
test ! -e "${MANIFEST%.txt}.json"
PYTHONPATH=. .venv/bin/python scripts/profile_pipeline.py \
  --mode baseline \
  --manifest "$MANIFEST" \
  --diagnostic
```

Create this temporary text manifest after the fresh crawl, promotion, and
scoped downloader finish, then stop before `run_pipeline.py`. Do not add a
sibling JSON sidecar and do not pass `--skip-batch`. The profiler disables
startup purge and clears onboarding filters in the container commands. The
result remains exploratory and non-comparable.

Do not compare v1 with v2. City Coverage Expansion requires a checked-in v2
expectation derived from baseline-valid, reproduced evidence.

### Maintenance salvage helper for flaky Laserfiche agenda PDFs
- `scripts/repair_san_mateo_laserfiche_backlog.py` now distinguishes generated-PDF transport failures from permanent failures.
- The helper treats these generated-PDF failures as retryable and eligible for the slow retry lane:
  - `remote_disconnected`
  - `incomplete_read`
  - `connection_error`
  - `read_timeout`
  - `generated_pdf_html_retryable`
  - `invalid_partial_pdf`
- Watch `retry_stats` in `repair_finish` output when evaluating bad-tail salvage batches:
  - `generated_pdf_fetch_retries`
  - `generated_pdf_html_retryable`
  - `generated_pdf_transport_retryable`
  - `generated_pdf_invalid_partial_pdf`

### Laserfiche bad-page cleanup
- The pipeline now rejects known Laserfiche portal bad HTML instead of treating it as valid agenda content.
- The guard applies in three places:
  - extraction rejects polluted `.html` Laserfiche portal pages with an explicit poison reason
  - agenda segmentation marks those rows `failed` instead of `complete` or `empty`
  - summary generation refuses to summarize those rows
- The current bad-page detector covers:
  - explicit Laserfiche error pages
  - Laserfiche loading-shell/viewer pages that only contain placeholder text like `Loading...` and `Your browser does not support the video tag.`
- Use `scripts/reset_laserfiche_error_agenda_rows.py` to measure or reset already polluted derived rows.
- Dry run first:
```bash
docker compose run --rm pipeline python scripts/reset_laserfiche_error_agenda_rows.py --city san_mateo
docker compose run --rm pipeline python scripts/reset_laserfiche_error_agenda_rows.py --city san_mateo --json
```
- Apply reset only when no large backlog mutation job is running:
```bash
docker compose run --rm pipeline python scripts/reset_laserfiche_error_agenda_rows.py --city san_mateo --apply
```
- The reset clears poisoned derived state so those catalogs can be re-extracted later:
  - `Catalog.content`
  - `Catalog.summary`
  - agenda segmentation status/error fields
  - derived `AgendaItem` rows
  - catalog-level semantic embeddings
- Historical note:
  backlog metrics captured before this guard may overstate real progress for San Mateo because some `complete` and `empty` agenda segmentations were built from Laserfiche bad pages, not real agendas.

### Agenda report / staff memo cleanup
- The shared bad-content classifier also recognizes a separate non-Laserfiche document-shape category:
  - `single_item_staff_report_detected`
- This category is for `agenda` PDFs that are really single-item `Agenda Report` / `Administrative Report` staff memos rather than meeting-wide agendas.
- Segmentation marks these rows `failed` with the explicit reason instead of letting them churn as `empty`.
- Summary behavior is unchanged:
  agenda summaries still require segmented agenda items, so this category is a backlog-classification fix, not a new summary path.
- Cleanup for this category is opt-in so default Laserfiche bad-page cleanup stays narrow.
- The opt-in cleanup only targets unresolved document-shape backlog rows; it does not reset already summarized historical staff-report rows.
- Deferred follow-up: some remaining San Mateo `ElectronicFile.aspx` agenda rows are currently extractable but still classify as `single_item_staff_report_detected` under the document-shape cleanup rules. Do not change this classifier based on San Mateo alone. Revisit only if comparable evidence appears in additional cities or source families.
- Dry-run with document-shape rows included:
```bash
docker compose run --rm pipeline python scripts/reset_laserfiche_error_agenda_rows.py --city san_mateo --json --include-document-shape
```
- Apply reset for document-shape rows only when no large backlog mutation job is running:
```bash
docker compose run --rm pipeline python scripts/reset_laserfiche_error_agenda_rows.py --city san_mateo --apply --include-document-shape
```

### Summary hydration diagnostics
- Run this diagnostic in the configured pipeline environment:
```bash
docker compose run --rm pipeline python /app/scripts/diagnose_summary_hydration.py
docker compose run --rm pipeline python /app/scripts/diagnose_summary_hydration.py --city san_mateo
docker compose run --rm pipeline python /app/scripts/diagnose_summary_hydration.py --json
```
- Direct local runs without `DATABASE_URL` now fail fast by design instead of falling back to `test_db.sqlite`.
- SQLite is still acceptable when a test or ad hoc script passes an explicit `DATABASE_URL`, but it is no longer a supported runtime default.
- `scripts/diagnose_summary_hydration.py` mixes two kinds of metrics on purpose:
  - cumulative totals, such as `catalogs_with_summary`
  - unresolved backlog metrics, which only count rows where `summary` is still null
- When a hydrate batch succeeds, `catalogs_with_summary` can rise while unresolved backlog buckets stay flat or even rise slightly if the same batch also adds new content or produces `empty` segmentation outcomes.
- Read the CLI headings literally:
  - `Cumulative totals`
  - `Unresolved backlog totals`
  - `Backlog buckets (rows where summary is still null)`
- The backlog diagnostic answers "how much known work is unresolved?" It does not answer "did we scrape enough meetings across the full period?"

### City coverage audit
- `scripts/audit_city_coverage.py` answers the source-completeness question that backlog diagnostics cannot:
  - month-by-month `Event.record_date` coverage for a city
  - agenda document/catalog coverage for those events
  - downstream content/summary coverage on those agenda catalogs
- Example:
```bash
docker compose run --rm pipeline python /app/scripts/audit_city_coverage.py --city san_mateo --months 12
docker compose run --rm pipeline python /app/scripts/audit_city_coverage.py --city san_mateo --months 12 --json
```
- Month flags are advisory diagnostics:
  - `no_events`
  - `events_but_no_agendas`
  - `agendas_but_no_content`
  - `content_but_no_summaries`
  - `below_expected_cadence`
- The audit reports both raw `event_count` and a deduped meeting-style count based on `record_date + normalized event name`.
- `below_expected_cadence` uses the deduped meeting-style count, not raw event rows.
- The current in-progress month is still shown in the window, but it does not receive `below_expected_cadence` because partial months are not comparable to completed months.
- `below_expected_cadence` is meant to surface suspicious troughs, not to encode each city's true meeting schedule.
- Use the coverage audit alongside `scripts/diagnose_summary_hydration.py`:
  - coverage audit asks "did we capture enough of the city's meetings?"
  - hydration diagnostics ask "how much known catalog work is still unresolved?"

### Dead-code audit loop
- Prefer small cleanup batches over broad dead-code sweeps.
- First classify candidates into:
  - high-confidence dead runtime code
  - medium-confidence manual or legacy operator tools
  - non-code clutter such as archive artifacts or OS metadata files
- First-batch rule:
  - remove only the high-confidence candidates
  - update docs and tests in the same change
  - hold medium-confidence tools for a second review instead of deleting them on sight
- Useful inspection command:
```bash
rg -n "ground_truth_sync|similarity_worker|summarizer|run_gemma4_profile_verification|run_gemma4_host_metal_quality_checkpoint|run_gemma4_host_metal_strict_swap" pipeline scripts docs tests archive
```

Current archive note:
- `archive/pipeline/ground_truth_sync.py`, `archive/pipeline/similarity_worker.py`, and `archive/pipeline/summarizer.py` are historical/manual entrypoints that no longer belong on the supported `pipeline/` surface.
- `archive/scripts/run_gemma4_profile_verification.py`, `archive/scripts/run_gemma4_host_metal_quality_checkpoint.py`, and `archive/scripts/run_gemma4_host_metal_strict_swap.py` are archived Gemma 4 experiment runners, not current supported operator scripts.
- Treat those archived files as historical context only. If we revive one of those workflows, move it back to an active path with fresh docs and tests instead of treating the archive path as supported tooling.

### Onboarding-safe extraction mode
- `scripts/onboard_city_wave.sh` runs the pipeline in an onboarding-scoped extraction mode.
- That mode limits extraction to catalogs touched by the current city's staged URL set for the run window instead of waking up the full missing-content backlog.
- It also reduces parallel extraction pressure (`PIPELINE_ONBOARDING_MAX_WORKERS=1`, smaller chunks) and disables OCR fallback for the onboarding pipeline run (`TIKA_OCR_FALLBACK_ENABLED=false`).
- `PIPELINE_RUNTIME_PROFILE=onboarding_fast` now keeps onboarding on the gating path only:
  - the `run_pipeline.py` subprocess only crawls plus downloads/extracts staged URLs for the current city and run window
  - `scripts/onboard_city_wave.sh` then runs city-scoped segmentation and the search smoke check explicitly
  - skips table extraction, organization backfill, topic modeling, and roster synchronization during onboarding validation runs
- `scripts/onboard_city_wave.sh` now performs an explicit crawler image preflight before running a city crawl.
  - it resolves the crawler image name from `docker compose config --images`
  - it fails fast with a rebuild instruction if that image is missing
  - it does not rely on implicit rebuilds inside the onboarding run
- The goal is decision-grade city verification without destabilizing Tika on unrelated historical backlog.

### PostgreSQL collation drift
- Detect the current state with:

```bash
docker compose run --rm -w /app pipeline python scripts/check_postgres_collation.py
docker compose run --rm -w /app pipeline python scripts/check_postgres_collation.py --json
```

- A non-zero exit means the stored database collation version does not match the container OS collation version.
- Do not auto-repair this on startup.
- Guarded local repair flow:

```bash
docker compose stop api worker pipeline crawler frontend monitor
docker compose exec -T postgres psql -U town_council -d town_council_db -c "REINDEX DATABASE town_council_db;"
docker compose exec -T postgres psql -U town_council -d town_council_db -c "ALTER DATABASE town_council_db REFRESH COLLATION VERSION;"
docker compose start api worker frontend monitor
```

- Why this is guarded:
  The server warning explicitly requires rebuilding collation-sensitive objects before refreshing the database metadata version. For this local stack, `REINDEX DATABASE` is the supported first step; if you have additional custom collation-sensitive objects outside normal indexes, repair them before refreshing the database version marker.

### Stable delta no-op confirmation
- `scripts/onboard_city_wave.sh` now distinguishes first-time onboarding failures from previously passing delta-crawl no-ops.
- If a city already has a verified fresh-evidence pass recorded in `city_metadata/city_rollout_registry.csv`, and the crawler exits successfully but stages no newer city-attributable rows, the run is recorded as `crawler_stable_noop`.
- `crawler_stable_noop` skips pipeline, segmentation, and search smoke for that city in that run because there is no fresh touched corpus to process.
- `scripts/evaluate_city_onboarding.py` treats that case as `pass` only for cities explicitly marked stable-no-op eligible in the rollout registry, and the output artifacts record the reason as `stable_delta_noop:<last_fresh_pass_run_id>`.
- First-time onboarding cities still require fresh staged evidence; zero evidence remains `crawler_empty` for them.

### First-time onboarding verification mode
- `scripts/onboard_city_wave.sh` now writes `verification_mode` into `runs.jsonl` for every onboarding attempt.
- Cities with `quality_gate=pass` in the rollout registry run in `confirmation` mode.
- Cities still in `pending` or `fail` state run in `first_time_onboarding` mode.
- Before a first-time baseline is captured, the runner now dry-runs a city-scoped full flush and auto-applies it only when stale stage/live rows already exist for that disabled pending/failing city.
- First-time onboarding still keeps the 3-run evidence policy, but the runner now captures a pre-run baseline artifact and restores the city's effective delta anchor between runs 2 and 3 so delta crawlers are measured against the same pre-run anchor instead of self-advancing after run 1.
- The baseline artifact lives under `experiments/results/city_onboarding/<run_id>/baselines/<city>.json` and records:
  - `baseline_event_count`
  - `baseline_max_record_date`
  - `baseline_max_scraped_datetime`
- The preflight flush artifact lives under `experiments/results/city_onboarding/<run_id>/preflight/<city>_flush.json` and records whether stale city state was detected and auto-flushed before baseline capture.
- The reset is city-scoped and removes rows that advance the city's crawl anchor beyond that captured baseline; it does not broaden into a full database rollback.
- If run 1 for a first-time city stages no evidence, the runner stops that city immediately instead of spending runs 2 and 3 on guaranteed `crawler_empty` repeats.

### Pending-city rewind recovery
- Use this only when a pending city was contaminated by pre-fix first-time onboarding runs that advanced its delta anchor before the current runner semantics existed.
- The supported recovery entrypoint is `scripts/rewind_pending_city_onboarding.py`.
- Safety rules:
  - dry-run first
  - city must still be `enabled=no`
  - city must still have `quality_gate` of `pending` or `fail`
  - stop write-capable services before `--apply`
- The rewind deletes only city-scoped verification-era state:
  - `event`
  - linked `document`
  - linked `data_issue`
  - unreferenced `catalog`
  - linked derived agenda/embedding rows via existing cascades
- Example shape:

```bash
docker compose stop api worker pipeline crawler frontend monitor
docker compose run --rm -w /app pipeline python scripts/rewind_pending_city_onboarding.py --city sunnyvale --since 2026-03-15T02:08:17Z
docker compose run --rm -w /app pipeline python scripts/rewind_pending_city_onboarding.py --city sunnyvale --since 2026-03-15T02:08:17Z --apply
docker compose start api worker frontend monitor
```

### Full city pipeline-state flush
- Use this when stale city rows remain in staging tables and a baseline-aware rewind is not enough.
- The supported recovery entrypoint is `scripts/flush_city_pipeline_state.py`.
- This flush removes city-scoped rows from:
  - `event_stage`
  - `url_stage`
  - `url_stage_hist`
  - `event`
  - linked `document`
  - linked `data_issue`
  - unreferenced `catalog`
- Shared catalogs are preserved when another city still references them.
- Safety rules:
  - dry-run first
  - use a city slug that is still `enabled=no`
  - stop write-capable services before `--apply` when running it manually
- Example shape:

```bash
docker compose stop api worker pipeline crawler frontend monitor
docker compose run --rm -w /app pipeline python scripts/flush_city_pipeline_state.py --city san_leandro
docker compose run --rm -w /app pipeline python scripts/flush_city_pipeline_state.py --city san_leandro --apply
docker compose start api worker frontend monitor
```

### City segmentation timeout behavior
- `scripts/segment_city_corpus.py` now bounds per-catalog agenda segmentation instead of letting one stuck catalog hang the whole city run indefinitely.
- The timeout is controlled by `CITY_SEGMENTATION_TIMEOUT_SECONDS` and defaults to `120`.
- `--segment-mode maintenance` reuses the same heuristic-first agenda parsing path as `scripts/hydrate_repaired_city_catalogs.py`, so city-wide backlog runs can skip LLM-first extraction when the extracted agenda text is already structured enough for the deterministic parser.
- Maintenance mode keeps successful terminal states unchanged:
  - `complete`
  - `empty`
- `failed` remains retryable so a later run can recover from transient failures.
- Watch these counters when the goal is shrinking `agenda_missing_summary_without_items` instead of only processing repaired rows:
  - `llm_attempted`
  - `llm_skipped_heuristic_first`
  - `heuristic_complete`
  - `timeout_fallbacks`
- `pipeline/agenda_resolver.py` now evaluates agenda sources lazily in the documented priority order `Legistar -> HTML -> LLM`, so deterministic sources can satisfy segmentation without paying the full LLM cost first.
- Legistar exports are filtered before acceptance so portal wrapper rows like `Call to Order`, `Roll Call`, and meeting-header scaffolding do not force otherwise-structured agendas into the LLM fallback path.
- `pipeline/agenda_legistar.py` now treats the known tenant-specific Legistar `400` (`Agenda Draft Status` / public visibility setting not configured) as an unsupported cross-check capability, not as a content-quality failure.
  - the capability miss is memoized per client with a TTL (`LEGISTAR_EVENT_ITEMS_CAPABILITY_TTL_SECONDS`)
  - cache scope is per worker process, not cross-worker shared state
  - once detected, later agenda resolution skips the same doomed Legistar cross-check until the per-process TTL expires
- Base `docker-compose.yml` runtime defaults are now shared/prod safe:
  - `STARTUP_PURGE_DERIVED=false` by default for `api`, `worker`, and `pipeline`
  - the base API service no longer runs `uvicorn --reload`
  - dev-only convenience now lives in `docker-compose.dev.yml`
- Frontend protected catalog reads and privileged actions now flow through same-origin Next route handlers instead of embedding `NEXT_PUBLIC_API_AUTH_KEY` in the browser bundle.
  - required frontend server-side env:
    - `INTERNAL_API_BASE_URL` for backend-to-backend calls, default `http://api:8000`
    - `API_AUTH_KEY` for forwarding privileged requests
- Frontend CSP is now generated per request in `frontend/proxy.js` using a nonce-based `script-src`.
  - `NEXT_PUBLIC_API_URL` remains public configuration and is used in `connect-src`
  - when `APP_ENV` is not `dev`, `NEXT_PUBLIC_API_URL` must be set to a non-localhost origin at build time
- On timeout, the script records a terminal catalog failure:
  - `agenda_segmentation_status=failed`
  - `agenda_segmentation_item_count=0`
  - `agenda_segmentation_attempted_at=<now>`
  - `agenda_segmentation_error=agenda_segmentation_timeout:<seconds>s`
- The city runner continues to the next catalog and prints a summary line with `complete`, `empty`, `failed`, and `timed_out` counts.
- This does not relax onboarding gates; it only converts an infinite wait into an explicit catalog outcome that the evaluator can grade.

### Staged hydration progress output
- `scripts/staged_hydrate_cities.py` now emits live stage and per-catalog segmentation progress in normal mode so long-running maintenance runs no longer appear idle.
- `scripts/staged_hydrate_cities.py` is now the preferred operator entrypoint for shrinking a city-wide unresolved agenda backlog.
- Maintenance runs can pass through the same backlog-oriented controls used by the repaired-row helper:
  - `--segment-mode maintenance`
  - `--agenda-timeout-seconds <seconds>`
  - `--summary-timeout-seconds <seconds>`
  - `--summary-fallback-mode deterministic`
- Each chunk now includes unresolved-backlog deltas so operators can tell whether the broad backlog is actually shrinking:
  - `agenda_missing_summary_without_items`
  - `agenda_missing_summary_with_items`
  - `catalogs_with_summary`
  - `agenda_unresolved_segmentation_status_counts`
- Expected progress shape:
  - city start
  - before snapshot
  - segmentation start
  - per-catalog segmentation start/finish lines with running counts
  - summary start/finish
  - city finish with after-state delta
- `--json` remains machine-readable only and does not mix human progress lines into stdout.

### Optional: Reindex Meilisearch only (no extraction/AI)
Default pipeline and batch runs now rely on targeted per-catalog reindex hooks. Use the full rebuild only when you changed indexing logic (or you want to refresh search after cleaning up bad HTML in stored titles):
```bash
docker compose run --rm pipeline python reindex_only.py
```

### Extraction failure recovery
- Batch extraction now stops retrying deterministic failures forever.
- Catalogs with `catalog.extraction_status=failed_terminal` are excluded from the default extraction backlog until an operator forces re-extraction.
- Targeted recovery path:

```bash
curl -X POST "http://localhost:8000/extract/<CATALOG_ID>?force=true" \
  -H "X-API-Key: $API_AUTH_KEY"
```

- Add `ocr_fallback=true` when you need the slower OCR retry path for scan-heavy PDFs.
- Rows with `content` already present but missing `entities` still remain eligible for NLP-only batch work; they do not need extraction recovery.

## GitHub Pages static demo

The Pages build is demo-only and uses fixtures from `frontend/public/demo`.

### Local demo preview

This is a separate build, not a runtime switch. Use the Node version declared
in `frontend/package.json` and lockfile-installed dependencies. Do not build
live and sample mode concurrently in the same directory. These commands serve
the export at its configured `/town-council/` base path without another package:

```bash
cd frontend
NEXT_PUBLIC_DEMO_MODE=true STATIC_EXPORT=true npm run build -- --webpack
mkdir -p ../.cache/sample-preview/town-council
cp -R out/. ../.cache/sample-preview/town-council/
python3 -m http.server 13001 --bind 127.0.0.1 --directory ../.cache/sample-preview
```

Open `http://localhost:13001/town-council/`. The persistent synthetic/read-only
label distinguishes invented fixtures from local records. The preview uses
keyword matching, not semantic retrieval. It cannot generate content or contact
the backend for unsupported reads. Missing/stale examples are intentional;
fictional source PDFs are not available. Polished examples are not evidence of
extraction accuracy; see the [agenda comparison](reviews/2026-10-18-agenda-fallback-comparison.md).

To return, stop the preview server. Open the Docker app at
`http://localhost:3000`. If running Next.js directly, unset both flags, rebuild,
and start a live server; changing flags on an already built sample is not enough:

```bash
unset NEXT_PUBLIC_DEMO_MODE STATIC_EXPORT
npm run build -- --webpack
npm start
```

The browser API origin is selected by `NEXT_PUBLIC_API_URL` during the build
(local default `http://localhost:8000`). Protected content and actions use
same-origin `/api/` routes; their server target is `INTERNAL_API_BASE_URL`
(Compose default `http://api:8000`). The browser never receives `API_AUTH_KEY`.
Choose the existing `ALLOWED_ORIGINS` configuration to match a custom frontend
origin rather than disabling CORS. Separate preview builds do not modify local
records, models, or indexes.

### CI deploy workflow
- Workflow file: `.github/workflows/pages-demo.yml`
- Trigger: push to `master` or manual dispatch
- Output: static export deployed to GitHub Pages

## Protected catalog and write endpoints
These routes require `X-API-Key`:
- `GET /catalog/{catalog_id}/content`
- `GET /catalog/{catalog_id}/derived_status`
- `GET /catalog/{catalog_id}/agenda_items`
- `POST /summarize/{catalog_id}`
- `POST /segment/{catalog_id}`
- `POST /topics/{catalog_id}`
- `POST /extract/{catalog_id}`
- `POST /votes/{catalog_id}`
- `POST /report-issue`

Docker dev default key:
- `API_AUTH_KEY=dev_secret_key_change_me`

Frontend server-side proxy must set:
- `INTERNAL_API_BASE_URL` for backend-to-backend calls, default `http://api:8000`
- `API_AUTH_KEY` for forwarding privileged requests

Task polling note:
- `GET /tasks/{task_id}` expects a valid UUID task ID; malformed IDs return `400`

## Local AI tuning
Default local model: Gemma 3 270M (trained for up to 32K context).

HTTP API mode:
- `LOCAL_AI_HTTP_API=ollama` keeps the default Ollama `/api/generate` protocol.
- `LOCAL_AI_HTTP_API=openai_compat` uses an OpenAI-compatible `/v1/chat/completions` server such as MLX-LM.

We default to a smaller context window for Docker stability/performance. Tune via env vars (worker reads them):
- `LLM_CONTEXT_WINDOW` (default `16384`, max for this model: `32768`): sent
  to Ollama as `options.num_ctx`. OpenAI-compatible MLX-LM profiles keep the
  same app-side input truncation knobs, but context capacity is controlled by
  the host MLX server and selected model.
- `LLM_SUMMARY_MAX_TEXT` (default `30000`): trims the source text before the
  prompt is built; lowering this reduces prompt size but does not raise the
  model context window.
- `LLM_SUMMARY_MAX_TOKENS` (default `512`): sent to Ollama as `num_predict`,
  which controls the output token budget.
- `LLM_AGENDA_MAX_TEXT` (default `60000`)

### LocalAI process model guardrail
LocalAI (llama.cpp) loads the GGUF model into the current *process*.

Celery's default prefork worker model uses multiple processes, which would duplicate the model in RAM and can OOM the host.
This repo fails fast by default if the worker is started with an unsafe pool/concurrency configuration.

Backend-aware defaults:
- `LOCAL_AI_BACKEND=inprocess`:
  - use `--pool=solo --concurrency=1`
- `LOCAL_AI_BACKEND=http` (conservative profile for inference decoupling and throughput stabilization):
  - use `--pool=prefork --concurrency=3`
  - inference service caps: ~4GB RAM / 2 CPU
  - `LOCAL_AI_HTTP_PROFILE=conservative` (default)
    - longer timeout, zero provider retries for summary/topic workloads
  - `LOCAL_AI_HTTP_PROFILE=balanced`
    - shorter timeout, small provider retry budget after SLO gate pass
  - operation-specific timeout overrides (fallback to global timeout if unset):
    - `LOCAL_AI_HTTP_TIMEOUT_SEGMENT_SECONDS`
    - `LOCAL_AI_HTTP_TIMEOUT_SUMMARY_SECONDS`
    - `LOCAL_AI_HTTP_TIMEOUT_TOPICS_SECONDS`

Override (not recommended):
- `LOCAL_AI_ALLOW_MULTIPROCESS=true`
  - Use only if you understand the memory impact (each worker process loads its own model copy).

Security logging rule:
- Do not log API key values or key fragments. Log only path/client metadata on auth failures.

### Meilisearch reader-key operations

API and semantic readers use `MEILI_SEARCH_KEY`. Pipeline and worker indexing
paths use `MEILI_MASTER_KEY`. Outside development, both readers fail startup
when the reader key is missing or unsafe; they never retry with the master key.
Base Compose runs Meilisearch with `MEILI_ENV=production`, which enforces its
production master-key requirements. The development overlay is the only
checked-in path that selects Meilisearch development mode.
When local `.env` customizes `MEILI_MASTER_KEY` but leaves `MEILI_SEARCH_KEY`
blank, the development overlay gives readers the same local credential. An
explicit `MEILI_SEARCH_KEY` still takes precedence.

Create a key scoped to search and read statistics from the `documents` index:

```bash
: "${MEILI_URL:?set the Meilisearch URL}"
: "${MEILI_MASTER_KEY:?set the operator master key}"
umask 077
MEILI_MASTER_HEADER_FILE=$(mktemp)
MEILI_SEARCH_HEADER_FILE=$(mktemp)
trap 'rm -f "$MEILI_MASTER_HEADER_FILE" "$MEILI_SEARCH_HEADER_FILE"' EXIT
printf 'Authorization: Bearer %s\n' "$MEILI_MASTER_KEY" >"$MEILI_MASTER_HEADER_FILE"
KEY_RESPONSE=$(curl --connect-timeout 2 --max-time 10 -fsS -X POST \
  "$MEILI_URL/keys" \
  -H "@$MEILI_MASTER_HEADER_FILE" \
  -H "Content-Type: application/json" \
  --data-binary '{"name":"Town Council readers","actions":["search","stats.get"],"indexes":["documents"],"expiresAt":null}')
MEILI_SEARCH_KEY=$(printf '%s' "$KEY_RESPONSE" | .venv/bin/python -c \
  'import json,sys; print(json.load(sys.stdin)["key"])')
MEILI_SEARCH_KEY_UID=$(printf '%s' "$KEY_RESPONSE" | .venv/bin/python -c \
  'import json,sys; print(json.load(sys.stdin)["uid"])')
printf 'Authorization: Bearer %s\n' "$MEILI_SEARCH_KEY" >"$MEILI_SEARCH_HEADER_FILE"
export MEILI_SEARCH_KEY MEILI_SEARCH_KEY_UID
```

Store `MEILI_SEARCH_KEY` in the deployment secret source and retain
`MEILI_SEARCH_KEY_UID` in the operator key inventory. Do not print either
value. The UID is not passed to application containers.

Before deploying, use the master key only from the operator shell to inspect
`GET /keys/{uid}` and prove the candidate value and scope are exact:

```bash
KEY_RECORD=$(curl --connect-timeout 2 --max-time 10 -fsS \
  "$MEILI_URL/keys/$MEILI_SEARCH_KEY_UID" \
  -H "@$MEILI_MASTER_HEADER_FILE")
printf '%s' "$KEY_RECORD" | .venv/bin/python -c \
  'import json,sys; from pathlib import Path; r=json.load(sys.stdin); expected=Path(sys.argv[1]).read_text().removeprefix("Authorization: Bearer ").strip(); assert r["uid"] == sys.argv[2] and r["key"] == expected and r["actions"] == ["search","stats.get"] and r["indexes"] == ["documents"]' \
  "$MEILI_SEARCH_HEADER_FILE" "$MEILI_SEARCH_KEY_UID"
```

Verify reader behavior without modifying index data:

```bash
curl --connect-timeout 2 --max-time 10 -fsS -X POST \
  "$MEILI_URL/indexes/documents/search" \
  -H "@$MEILI_SEARCH_HEADER_FILE" -H "Content-Type: application/json" \
  --data-binary '{"q":"","limit":1}' >/dev/null
curl --connect-timeout 2 --max-time 10 -fsS \
  "$MEILI_URL/indexes/documents/stats" -H "@$MEILI_SEARCH_HEADER_FILE" >/dev/null
test "$(curl --connect-timeout 2 --max-time 10 -sS -o /dev/null \
  -w '%{http_code}' "$MEILI_URL/indexes/documents/settings" \
  -H "@$MEILI_SEARCH_HEADER_FILE")" = 403
test "$(curl --connect-timeout 2 --max-time 10 -sS -o /dev/null \
  -w '%{http_code}' "$MEILI_URL/keys" -H "@$MEILI_SEARCH_HEADER_FILE")" = 403
```

Deploy or rotate:

1. Create and preflight the replacement key.
2. Set `MEILI_SEARCH_KEY` in the deployment secret source.
3. For a non-development deployment, run
   `APP_ENV=production docker compose -f docker-compose.yml up -d --build
   --force-recreate api semantic` so reader images are rebuilt without local
   environment files. Local development uses the base-plus-development
   Compose files documented in the quickstart.
4. Verify API health and a representative lexical/semantic search.
5. Revoke the previous key only after both readers pass.

Revoke a retired key:

```bash
curl --connect-timeout 2 --max-time 10 -fsS -X DELETE \
  "$MEILI_URL/keys/$RETIRED_MEILI_SEARCH_KEY_UID" \
  -H "@$MEILI_MASTER_HEADER_FILE"
rm -f "$MEILI_MASTER_HEADER_FILE" "$MEILI_SEARCH_HEADER_FILE"
trap - EXIT
```

Rollback by restoring the previous scoped reader key, recreating `api` and
`semantic` with `--build --force-recreate`, and verifying health/search. Never
restore `MEILI_MASTER_KEY` to reader containers. If the previous key was
already revoked, create and preflight a new scoped key instead.

Provider error policy:
- Provider transport code raises typed errors (`ProviderTimeoutError`, `ProviderUnavailableError`, `ProviderResponseError`).
- Orchestrator mapping:
  - timeout/unavailable => retry path
  - response error => deterministic fallback path (no transport retry loop)
- Non-agenda deterministic summary fallback is maintenance/backfill-only and requires
  `summary_fallback_mode="deterministic"`; direct interactive summary tasks keep their
  existing retry/error behavior.
- `extract_agenda` on the HTTP provider skips transport retries and falls back to the local heuristic parser after the first timeout/unavailable response. This avoids paying the same long queue wait twice before segmentation degrades to its deterministic path.
- Under the conservative HTTP profile, summary/topic operations also skip provider-level retries so Celery owns the retry and the worker does not immediately re-enter the same saturated inference queue.
- HTTP provider classification:
  - timeout => `ProviderTimeoutError` (retryable)
  - transport/unreachable/5xx => `ProviderUnavailableError` (retryable)
  - malformed JSON/payload shape errors/empty response/HTTP 4xx => `ProviderResponseError` (deterministic, non-retryable)

Provider token/latency telemetry (HTTP backend):
- Additional best-effort fields are emitted when backend stats are available:
  - `ttft_ms`
  - `prompt_tokens`
  - `completion_tokens`
  - `tokens_per_sec`
  - `prompt_eval_duration_ms`
  - `eval_duration_ms`
- Metrics:
  - `tc_provider_ttft_ms`
  - `tc_provider_tokens_per_sec`
  - `tc_provider_prompt_tokens_total`
  - `tc_provider_completion_tokens_total`
- These are observational only; they do not change retry/timeout behavior.

A/B artifact integration (v1):
- `scripts/run_ab_eval.sh` captures best-effort provider telemetry from final task payloads.
- `scripts/collect_ab_results.py` carries telemetry into `ab_rows.csv` / `ab_rows.json`.
  The CLI remains stable; row loading and field normalization live behind `scripts/collect_ab_results_rows.py`.
- `scripts/score_ab_results.py` reports TTFT/TPS/token rollups and deltas.
- These telemetry metrics are reporting-only in this phase and are not part of pass/fail gates.

## Inference Decoupling & Throughput Stabilization Soak Evidence Tiers

Policy guardrails:
- Shared workflows are local-first by default.
- Optional remote acceleration is personal/opt-in and should fail fast if unreachable.
- Baseline soak integrity depends on consistent baseline target conditions across days.

Run profile:
- `env/profiles/m5_conservative.env` for the current M5 Pro baseline host.
- `env/profiles/gemma4_e2b_second_tier.env` for diagnostic Gemma 4 verification only.
  - not baseline-valid
  - raises `INFERENCE_MEM_LIMIT` to `10G`
  - keeps the checked-in M5 conservative HTTP timeout budgets
- `env/profiles/profile_manifest.csv` is the active profile inventory.

Shared gate table:
- `provider_timeout_rate`:
  - source: `tc_provider_timeouts_total / tc_provider_requests_total`
  - threshold: `< 1.0%`
  - fail action: remain conservative; investigate latency/queue
- `timeout_storms`:
  - source: retry/timeout log correlation
  - threshold: `0`
  - fail action: block promotion; tune infra limits
- `queue_wait_p95`:
  - source: worker queue latency trend
  - threshold: no sustained upward backlog trend
  - fail action: hold promotion; tune `OLLAMA_NUM_PARALLEL` or concurrency
- `segment_p95_s` and `summary_p95_s`:
  - source: task timing rollups
  - threshold: stable vs baseline (no persistent degradation)
  - fail action: hold promotion; investigate workload/profile
- `search_p95_regression_pct`:
  - source: API performance checks
  - threshold: `<= 15%` regression
  - fail action: hold promotion; prioritize API responsiveness
- `ttft_ms` and `tokens_per_sec` drift:
  - source: provider telemetry
  - threshold: no persistent adverse drift
  - fail action: hold promotion; investigate context/workload mix

Decision rule:
- `2-day validation`:
  - use for targeted stabilization acceptance after a focused fix
  - requires a baseline-valid 2-day conservative window with run-local provider deltas present for both days
  - a passing 2-day window is sufficient to conclude that a targeted stabilization change behaved correctly under the current baseline
- `7-day promotion-grade confirmation`:
  - use when the team explicitly wants stronger rollout confidence before balanced-profile evaluation or milestone promotion
  - requires all gates to pass continuously through day 7
- For either tier:
  - if any gate fails, remain conservative and rerun soak after tuning
  - if any gate is `INCONCLUSIVE`, treat the evidence as unusable until telemetry is restored
- A clean 7-day conservative week makes balanced eligible for opt-in evaluation only; conservative remains the default recommendation.

Current interpretation:
- the earlier failing short-window timeout readouts were invalidated by the soak provider delta-accounting bug
- stale cumulative Redis counters were previously being treated as fresh run-local timeout deltas
- the corrected conservative validation window `soak_20260323_deltafix_day1` + `soak_20260323_deltafix_day2` is the first trustworthy post-fix short-run evidence
- that corrected 2-day window passed with zero run-local provider timeouts, so `extract_agenda` is no longer the active blocker on the basis of the current evidence

## Pipeline profiling

Use the profiling harness when you need to rank the biggest end-to-end runtime bottlenecks with evidence instead of guessing from logs.

## Gemma 4 historical experiments

The Gemma 4 second-tier experiment runners are now archived under `archive/scripts/`.
Treat them as historical reference only, not as supported operator workflows:
- `archive/scripts/run_gemma4_profile_verification.py`
- `archive/scripts/run_gemma4_host_metal_strict_swap.py`
- `archive/scripts/run_gemma4_host_metal_quality_checkpoint.py`

If we revive any of those experiments, move the script back into `scripts/` and refresh the runbook instead of treating the archived path as a supported command.

Interpretation rules:
- if treatment is missing a reviewer-significant major agenda item on any catalog, the checkpoint result is `Kill`, not `Iterate`
- if treatment passes manual review and is not worse than control by more than 10 QA severity points on any catalog, it may advance to broader host-Metal tuning
- do not use this checkpoint to justify a default runtime change

Modes:
- `triage`
  - fast local diagnosis on a representative slice
  - diagnostic only
- `baseline`
  - pinned manifest under `profiling/manifests/`
  - baseline-valid captures are intended for apples-to-apples comparison across runs
  - diagnostic baseline captures remain non-comparable

Commands:
```bash
cd "$REPO_ROOT"
PYTHONPATH=. .venv/bin/python scripts/profile_pipeline.py --mode triage
PYTHONPATH=. .venv/bin/python scripts/profile_pipeline.py --mode baseline --manifest profiling/manifests/<name>.txt
PYTHONPATH=. .venv/bin/python scripts/profile_pipeline.py --mode baseline --manifest profiling/manifests/<name>.txt --diagnostic
PYTHONPATH=. .venv/bin/python scripts/analyze_pipeline_profile.py --run-id <run_id>
```

`run_manifest.json` is the profiler's sole mutable validity authority. It starts
with `baseline_valid=false` and changes to `true` only after a
non-diagnostic baseline run has verified terminal artifacts and tracked
manifest identity. Diagnostic captures always remain `false` and are not
comparable evidence.

The fresh-work trace uses a temporary plain-text manifest under
`experiments/results/`, verifies that no sibling `.json` sidecar exists, and
runs both core and batch processing. The harness rejects retired synthetic
replay sidecars before creating run artifacts.

Runtime note:
- `triage` manifest selection is resolved inside the running Docker stack so it uses the same database/runtime context as the live pipeline.
- `baseline` manifest parsing remains file-only and can run from the host.
- selected-manifest profiling runs are workload-only by default, so they intentionally skip unrelated global prelude work such as staged promotion and downloader processing.

Artifacts:
- `experiments/results/profiling/<run_id>/run_manifest.json`
  - tracked workload identity, profile env, the authoritative baseline-valid
    flag, and pre-run provider counters
- `experiments/results/profiling/<run_id>/spans.jsonl`
  - append-only orchestrator, dispatch, and task timing evidence
  - `task_start` rows mark worker-attempt starts; an unmatched start lowers
    confidence because the attempt did not produce a terminal timing row
  - task dispatch rows pair `before` publish attempts with `after` rows only
    when Celery's broker publish call returns; a missing `after` row is
    incomplete dispatch evidence, not a task outcome
  - each dispatch attempt records its own publish timestamp, including retries
  - task spans include the Celery `task_id`, a per-attempt `execution_id`, the
    optional `retry_ordinal`, and optional broker `redelivered` metadata
- `experiments/results/profiling/<run_id>/summary.json`
  - ranked bottleneck summary
- `experiments/results/profiling/<run_id>/top_bottlenecks.md`
  - human-readable top-3 report

What is measured:
- orchestrator wall-clock phases from `run_pipeline.py` and `run_batch_enrichment.py`
- subprocess phase timings
- extraction chunk timings
- Celery queue wait via `tc_task_queue_wait_seconds`
- task execution timings via `tc_celery_task_duration_seconds`
- phase timings via `tc_pipeline_phase_duration_seconds`
- existing provider telemetry correlation (`tc_provider_*`)

Interpretation rules:
- treat missing queue timestamps or missing provider telemetry as reduced confidence, not as zero cost
- queue wait and execution time are intentionally separated so backlog is not mistaken for slow model/runtime execution
- interpret retry ordinal and broker redelivery independently: one task
  attempt may be retried, redelivered, both, or neither
- treat an unknown retry ordinal as reduced-confidence task evidence
- queue wait is recorded only for a known initial, non-redelivered attempt;
  inherited timestamps on retries and redeliveries are not treated as queue time
- interpret `task_dispatch` and `task_span` separately: dispatch rows describe
  producer-side broker publication, while task spans describe worker execution
- unmatched dispatch rows or retry attempts without dispatch evidence reduce
  report confidence
- `baseline-valid` requires a tracked manifest identity, stable workload
  conditions, and verified terminal artifacts; `triage` and `--diagnostic`
  runs remain false
- profiling artifacts are observational and should not be used as a source of business truth
- `result.json` is the primary contract for elapsed-time totals; if totals are incomplete or derived from fallback spans, the analyzer should mark the run `reduced-confidence`
- zero-work summary/agenda/entity/org/people backlog phases should now be nearly free because the default orchestration invokes their callable runners directly instead of spawning Python subprocesses
- default pipeline maintenance backfills now use backlog-specific latency guards:
  - agenda segmentation runs in `maintenance` mode with heuristic-first routing and a shorter maintenance timeout
  - summary hydration runs with a shorter maintenance timeout and deterministic fallback enabled only for provider timeout/unavailable/empty-response failures when deterministic fallback mode is explicitly selected
- interpret the one-line backlog logs as the primary maintenance evidence:
  - `agenda_segmentation_backfill ... llm_skipped_heuristic_first=... heuristic_complete=... timeout_fallbacks=...`
  - `summary_hydration_backfill ... changed_catalogs=... agenda_deterministic_complete=... llm_complete=... deterministic_fallback_complete=... reindexed=... reindex_failed=... embed_enqueued=...`

Manifest guidance:
- keep baseline manifests checked in under `profiling/manifests/`
- use plain-text catalog lists only; duplicate or nonpositive IDs fail before a run starts
- use stable catalog sets when you want longitudinal comparisons
- compare only when the run and checked-in expectation identify the same
  tracked manifest contract
- if cache/artifact state differs materially between runs, treat the comparison as diagnostic only

### Automated daily soak harness (current local baseline host: M5 Pro)

Fixed manifest:
- `experiments/soak_catalogs_m1_v1.txt`
  - current cycle: `609`, `933`

Scripts:
- `scripts/run_soak_day.sh`
  - writes `experiments/results/soak/<run_id>/run_manifest.json` with:
    - profile identity (`LOCAL_AI_BACKEND`, `LOCAL_AI_HTTP_API`, `LOCAL_AI_HTTP_PROFILE`, `LOCAL_AI_HTTP_MODEL`, `WORKER_CONCURRENCY`, `WORKER_POOL`, `OLLAMA_NUM_PARALLEL`)
    - soak corpus identity (`catalog_ids`, `catalog_count`, source catalog file)
    - `baseline_valid=false` until the run finishes with no segment or summarize failures
    - pre-run worker-provider counters (`provider_counters_before_run`)
    - baseline capture status (`provider_counters_before_run_available`, `provider_counters_before_run_source`, optional `provider_counters_before_run_error`)
  - uses the same worker scrape strategy ordering as post-run collection:
    - strategy A: HTTP probe to `http://localhost:8001/metrics`
    - strategy B: collector-based registry exposition (`RedisProviderMetricsCollector`)
  - preflight `/health` poll for 60 seconds (default)
  - one fast self-heal attempt via the base-plus-development Compose stack for
    `inference`, `worker`, `api`, `pipeline`, and `frontend`
  - falls back to `scripts/dev_up.sh` only if fast recovery fails
  - treats a successful pre-run worker scrape with no provider series yet as a valid zero baseline (`provider_counters_before_run_source=zero_baseline_no_provider_series`)
  - marks day `stack_offline` and exits cleanly if recovery fails
  - records preflight recovery diagnostics on `stack_offline` days:
    - `preflight_recovery_attempted`
    - `preflight_recovery_result`
    - `preflight_recovery_output`
    - `preflight_compose_ps`
  - runs `extract -> segment -> summarize` for each CID
  - continues on per-task failures; extract failures are non-gating warnings while segment/summarize failures are gating
  - records additional failure diagnostics in `day_summary.json`:
    - `task_submission_failures`
    - `task_poll_timeouts`
    - refined `failure_reason` (`task_submission_failures`, `task_poll_timeout`, `gating_phase_failures`)
  - records `phase_duration_p95_s_capped` for queue-proxy drift analysis while retaining raw p95 fields
- `scripts/collect_soak_metrics.py`
  - stores raw snapshots:
    - `experiments/results/soak/<run_id>/api_metrics.prom`
    - `experiments/results/soak/<run_id>/worker_metrics.prom`
  - scrapes worker metrics by executing Python inside the worker container
    (does not depend on `curl`/`wget` being installed in the image)
  - uses two scrape strategies with bounded retries:
    - strategy A: HTTP probe to `http://localhost:8001/metrics` in the worker container
    - strategy B: fallback to collector-based registry exposition in the worker container (`RedisProviderMetricsCollector`)
  - marks `worker_scrape_failed` only when both strategies fail across retry attempts
  - annotates provider telemetry availability:
    - `provider_metrics_present`
    - `provider_metrics_reason` (`ok`, `worker_scrape_failed`, `no_provider_series`)
  - computes run-local provider deltas using the manifest baseline plus the post-run worker scrape:
    - `provider_requests_delta_run`
    - `provider_timeouts_delta_run`
    - `provider_retries_delta_run`
    - `provider_timeout_rate_run`
  - rejects legacy/malformed `tc_provider_*` baseline payloads rather than silently treating them as zero baselines
  - adds hotspot diagnostics from `tasks.jsonl`:
    - `slowest_phase`
    - `slowest_catalog_id`
    - `slowest_duration_s`
    - `segment_max_s`
    - `summary_max_s`
  - updates `experiments/results/soak/<run_id>/day_summary.json`
- `scripts/evaluate_soak_week.py`
  - reads an arbitrary window via `--window-days` and emits:
    - `experiments/results/soak/soak_eval_<N>d.json`
    - `experiments/results/soak/soak_eval_<N>d.md`
  - keeps gate/evidence evaluation behind `scripts/evaluate_soak_week_gates.py`; command and output contracts stay unchanged
  - treats run-local provider deltas as the only trustworthy timeout evidence for either tier
  - treats legacy cumulative-only summaries as diagnostic and marks timeout-rate gate `INCONCLUSIVE`
  - emits `overall_status` (`PASS|FAIL|INCONCLUSIVE`) while keeping `overall_pass` for compatibility
  - emits per-gate `gate_statuses` and `gate_reasons`
  - emits `baseline_valid`, `baseline_artifact_days`, and `evidence_quality_reasons`
  - annotates `telemetry_confidence` (`high|degraded`) based on worker metrics availability
    and whether provider requests were observed during successful phases

Baseline-valid soak requirements:
- same profile settings and soak corpus across the whole evaluated window
- `run_manifest.json` present for each day
- `provider_requests_delta_run`, `provider_timeouts_delta_run`, and `provider_retries_delta_run` present for each day
- zero-valued provider baselines count as valid evidence when the pre-run worker scrape succeeded
- evaluate a fresh hardened window only; do not mix pre-hardening and post-hardening artifacts for either validation or promotion

Manual run:
```bash
cd "$REPO_ROOT" && RUN_ID="soak_$(date +%Y%m%d)" && ./scripts/run_soak_day.sh --run-id "$RUN_ID" --catalog-file experiments/soak_catalogs_m1_v1.txt --output-dir experiments/results/soak || true; PYTHONPATH=. .venv/bin/python scripts/collect_soak_metrics.py --run-id "$RUN_ID" --output-dir experiments/results/soak
```

2-day validation:
```bash
cd "$REPO_ROOT" && PYTHONPATH=. .venv/bin/python scripts/evaluate_soak_week.py --input-dir experiments/results/soak --window-days 2
```

7-day promotion-grade evaluation:
```bash
cd "$REPO_ROOT" && PYTHONPATH=. .venv/bin/python scripts/evaluate_soak_week.py --input-dir experiments/results/soak --window-days 7
```

### Wake policy for local schedule (required)

To reduce missed runs on macOS laptops:
```bash
sudo pmset repeat wake MTWRFSU 19:50:00
```

Install the daily launchd job:
```bash
REPO_ROOT="/absolute/path/to/town-council"
sed "s|__REPO_ROOT__|$REPO_ROOT|g" ops/launchd/com.towncouncil.soak.daily.plist > /tmp/com.towncouncil.soak.daily.plist
launchctl bootstrap gui/$(id -u) /tmp/com.towncouncil.soak.daily.plist && launchctl enable gui/$(id -u)/com.towncouncil.soak.daily
```

Notes:
- Schedule is system local timezone.
- launchd target time is 19:55 daily (system local timezone).
- `ops/launchd/com.towncouncil.soak.daily.plist` is a tracked template. Replace `__REPO_ROOT__` with your local repo path before bootstrapping it.
- Logs:
  - `<REPO_ROOT>/experiments/results/soak/launchd.out.log`
  - `<REPO_ROOT>/experiments/results/soak/launchd.err.log`

Shared filter semantics:
- `/search` and `/trends/*` now use one QueryBuilder path.
- Procedural/contact/trend-noise rules come from a centralized lexicon module to avoid cross-surface drift.

## Hybrid Semantic Discovery (`B`): Semantic Search

Semantic search is additive and disabled by default.

### Enable
Set:
- `SEMANTIC_ENABLED=true`
- `SEMANTIC_BACKEND=faiss|pgvector`

Recommended rollout sequence:
1. Keep `SEMANTIC_BACKEND=faiss` while pgvector schema/backfill is deployed.
2. Validate pgvector quality/perf with `SEMANTIC_BACKEND=pgvector` in staging/dev.
   - Phase 2 scope is meeting-level hybrid rerank, not agenda-item semantic retrieval.
3. Cut over production to pgvector.
4. Remove FAISS code path after 72h stable runtime and no incidents.

### Build semantic artifacts
```bash
docker compose run --rm semantic python ../pipeline/reindex_semantic.py
```

### Verify FAISS runtime availability (transitional only)
```bash
docker compose run --rm semantic python ../pipeline/check_faiss_runtime.py
```

### Diagnose semantic search
```bash
docker compose run --rm semantic python ../pipeline/diagnose_semantic_search.py --query zoning --limit 10
```

### Common failures
- `503 Semantic search is disabled`:
  - enable `SEMANTIC_ENABLED=true`.
- `503 Semantic index artifacts are missing`:
  - run `docker compose run --rm semantic python ../pipeline/reindex_semantic.py`.
- semantic mode returns too few records with strict filters:
  - check `semantic_diagnostics` fields (`k_used`, `expansion_steps`) in response.
- semantic mode returns lexical-looking records instead of semantic reranks:
  - check `semantic_diagnostics.retrieval_mode`; pgvector Phase 2 should report `hybrid_pgvector`.
  - check `semantic_diagnostics.degraded_to_lexical` and `semantic_diagnostics.skipped_reason`.
  - check `semantic_diagnostics.fresh_embeddings`, `missing_embeddings`, and `stale_embeddings`.
  - `missing_embeddings` or `stale_embeddings` means the API intentionally fell back to lexical ordering for those meetings.
- semantic mode works but is slower than expected:
  - check `semantic_diagnostics.engine`; `numpy` means fallback mode (FAISS unavailable in runtime).
  - NumPy fallback now uses partial top-k selection (`argpartition`) to reduce ranking overhead.
  - fix FAISS install/import, then rebuild artifacts with `docker compose run --rm semantic python ../pipeline/reindex_semantic.py`.
  - when using pgvector, verify Postgres has `vector` extension and `semantic_embedding` HNSW index.

### Guardrail note
FAISS + sentence-transformers memory is process-local. Keep single-process runtime
unless you intentionally override:
- `SEMANTIC_REQUIRE_SINGLE_PROCESS=true` (default)
- `SEMANTIC_ALLOW_MULTIPROCESS=false` (default)

Optional strict mode:
- `SEMANTIC_REQUIRE_FAISS=true`
  - fail fast if `faiss-cpu` is missing instead of using NumPy fallback.

## Agenda QA loop

Report only:
```bash
docker compose run --rm pipeline python run_agenda_qa.py
```

Report + targeted regeneration:
```bash
docker compose run --rm pipeline python run_agenda_qa.py --regenerate --max 50
```

Outputs:
- `data/reports/agenda_qa_<timestamp>.json`
- `data/reports/agenda_qa_<timestamp>.csv`

Implementation owners:
- `pipeline/agenda_qa.py` owns stored-item report/regeneration scoring.
- `pipeline/agenda_resolver_quality.py` owns resolver source-selection quality scoring.

## Agenda Segmentation Precision Tuning

Segmentation precision is configurable and defaults to balanced behavior.

### Mode
- `AGENDA_SEGMENTATION_MODE=balanced|aggressive|recall` (default `balanced`)
  - `balanced`: default precision/recall tradeoff
  - `aggressive`: stronger filtering for procedural/contact/TOC-like noise
  - `recall`: looser filtering when documents are sparse/irregular

### Supporting thresholds
- `AGENDA_MIN_TITLE_CHARS` (default `10`)
- `AGENDA_MIN_SUBSTANTIVE_DESC_CHARS` (default `24`, LLM-parsed descriptions only)
- `AGENDA_TOC_DEDUP_FUZZ` (default `92`, per-document title dedupe threshold)
- `AGENDA_PROCEDURAL_REJECT_ENABLED` (default `true`)

### Re-segment after tuning
```bash
curl -X POST "http://localhost:8000/segment/<CATALOG_ID>?force=true" \
  -H "X-API-Key: dev_secret_key_change_me"
```

Notes:
- TOC/body dedupe runs only within the current document extraction set.
- Procedural filtering uses exact/anchored phrases to avoid dropping substantive titles such as contract approvals.
- Fallback parsing rejects numbered lowercase line fragments (for example `16. in the appropriate...`) by checking the first alphabetical character, not the first character.
- Agenda summary generation now builds a structured decision brief from segmented agenda items:
  - deterministic scaffold (`BLUF`, `Why this matters`, `Top actions`, `Potential impacts`, `Unknowns`)
  - constrained LLM synthesis
  - grounding/pruning of unsupported lines
  - deterministic fallback when synthesis is weak.
- Parent-item context now carries across page boundaries, so sub-markers (`A.`, `1a.`, `i.`) after a page break are still treated as nested content.
- Tabular-fragment rejection is weighted: low alpha density is the primary signal; whitespace artifacts are auxiliary only.
- End-of-agenda stop uses composite evidence (legal/attestation tail). `Adjournment` alone does not terminate parsing.

## Decision Integrity (`A`): Vote/Outcome Extraction

Vote extraction is an optional async stage that runs on segmented agenda items.

### Enable the stage
Set:
- `ENABLE_VOTE_EXTRACTION=true`

## Issue Threads Foundation (`C v1`): Trends + Lineage

Feature flag:
- `FEATURE_TRENDS_DASHBOARD=true`

API smoke checks:
```bash
curl -fsS "http://localhost:8000/trends/topics?limit=5"
curl -fsS "http://localhost:8000/trends/compare?cities=berkeley&cities=cupertino&date_from=2025-01-01&date_to=2025-12-31"
curl -fsS "http://localhost:8000/catalog/<CATALOG_ID>/lineage"
```

Manual lineage recompute task:
```bash
docker compose exec -T worker celery -A pipeline.tasks call pipeline.tasks.compute_lineage_task
```

Notes:
- Trends are served from Meilisearch facets (`topics`) in v1.
- Lineage read endpoints are available even when `FEATURE_TRENDS_DASHBOARD=false`.
- Lineage recompute is full-graph and lock-protected to handle cascading component merges safely.
- `pipeline/semantic_backend_runtime.py` owns semantic backend selection,
  optional model adapters, and multiprocess worker detection. Backend modules
  import configuration directly and do not resolve behavior through a facade.

## Inference Decoupling & Throughput Stabilization Rollout (before city expansion)

1. Enable HTTP backend:
```bash
LOCAL_AI_BACKEND=http STARTUP_PURGE_DERIVED=false docker compose \
  -f docker-compose.yml -f docker-compose.dev.yml \
  up -d --build worker api pipeline inference
```
2. Create the local inference model alias once:
```bash
./scripts/setup_ollama_270m.sh /models/gemma-3-270m-it-Q4_K_M.gguf
```
3. Run backend parity tests:
```bash
.venv/bin/pytest -q tests/test_llm_backend_parity_*.py
```
4. If parity or SLOs regress, rollback immediately:
```bash
LOCAL_AI_BACKEND=inprocess WORKER_CONCURRENCY=1 WORKER_POOL=solo STARTUP_PURGE_DERIVED=false docker compose \
  -f docker-compose.yml -f docker-compose.dev.yml \
  up -d --build worker api pipeline
```
5. If the recent inference hardening commits cause regressions, rollback code explicitly:
```bash
git revert 85e2c66 d463e18 5ae10e2
```
6. If only telemetry collector hardening regresses scrape behavior:
```bash
git revert 85e2c66
```

City onboarding helper:
```bash
DRY_RUN=1 ./scripts/onboard_city_wave.sh wave1
```

Wave 1 targeted slice (Hayward + San Mateo):
```bash
RUN_ID="city_wave1_hayward_sanmateo_$(date +%Y%m%d_%H%M%S)"
DRY_RUN=1 ./scripts/onboard_city_wave.sh wave1 --cities hayward,san_mateo --runs 3 --run-id "$RUN_ID" --output-dir experiments/results/city_onboarding
DRY_RUN=0 ./scripts/onboard_city_wave.sh wave1 --cities hayward,san_mateo --runs 3 --run-id "$RUN_ID" --output-dir experiments/results/city_onboarding
docker compose run --rm -w /app -e STARTUP_PURGE_DERIVED=false pipeline python scripts/evaluate_city_onboarding.py --run-id "$RUN_ID" --cities hayward,san_mateo --output-dir experiments/results/city_onboarding
```

Artifacts:
- `experiments/results/city_onboarding/<run_id>/runs.jsonl`
- `experiments/results/city_onboarding/<run_id>/city_gate_eval.json`
- `experiments/results/city_onboarding/<run_id>/city_gate_eval.md`

Notes:
- `city_metadata/city_rollout_registry.csv` is the source of truth for wave membership, enabled-city state, and latest verified rollout evidence. `city_metadata/list_of_cities.csv` remains static place/source metadata only.
- `scripts/onboard_city_wave.sh` runs pipeline with `STARTUP_PURGE_DERIVED=false` to avoid wiping derived state between onboarding attempts.
- `scripts/onboard_city_wave.sh` now loads `wave1` / `wave2` membership from the rollout registry instead of hardcoded shell arrays.
- `scripts/onboard_city_wave.sh` now attempts city-scoped agenda segmentation after `run_pipeline.py` so segmentation gates reflect attempted outcomes instead of lingering `null` statuses.
- `scripts/onboard_city_wave.sh` now verifies that each crawl wrote city-attributable staging rows during the run window. A zero-exit crawl with no staged `event_stage`/`url_stage` evidence is recorded as `crawler_empty` and does not proceed to pipeline, segmentation, or search smoke.
- `scripts/evaluate_city_onboarding.py` now grades extraction and segmentation quality against the onboarding run's touched catalog set for that city, not the city's full historical backlog. Historical totals remain in the artifacts as diagnostic context.
- San Mateo now uses the official city Laserfiche legislative-records portal as its primary onboarding source instead of COSM/PrimeGov. PrimeGov remains out of scope because `sanmateo.primegov.com` is robots-blocked.
- San Mateo's Laserfiche spider emits canonical `san_mateo` source identity, uses a bounded bootstrap window when no trustworthy delta anchor exists, and builds the known-good Laserfiche listing query directly instead of depending on `CustomSearchService.aspx/GetSearchQuery`.
- Latest verified San Mateo evidence run is `city_wave1_san_mateo_20260314_004358`, which completed with `quality_gate=pass` under the run-window denominator.
- Legistar CMS crawlers now write normalized slug `Event.source` values (for example `san_mateo`) while onboarding evaluation still tolerates legacy spaced-name rows during transition.
- Flip `enabled` in `city_metadata/city_rollout_registry.csv` only after a city's latest verification artifacts show `quality_gate=pass`.

### Host profiles (recommended)

M5 MLX conservative opt-in:
```bash
# terminal 1
mlx_lm.server --model mlx-community/gemma-3-text-4b-it-4bit --host 127.0.0.1 --port 8080

# terminal 2
docker compose -f docker-compose.yml -f docker-compose.dev.yml up -d --build \
  postgres redis meilisearch tika semantic semantic-worker
STARTUP_PURGE_DERIVED=false docker compose --env-file .env --env-file env/profiles/m5_mlx_conservative.env \
  -f docker-compose.yml -f docker-compose.dev.yml up -d --build --no-deps \
  worker api pipeline frontend ingress
docker compose exec -T worker python scripts/worker_healthcheck.py
```

M5 MLX balanced opt-in:
```bash
# terminal 1
mlx_lm.server --model mlx-community/gemma-3-text-4b-it-4bit --host 127.0.0.1 --port 8080

# terminal 2
docker compose -f docker-compose.yml -f docker-compose.dev.yml up -d --build \
  postgres redis meilisearch tika semantic semantic-worker
STARTUP_PURGE_DERIVED=false docker compose --env-file .env --env-file env/profiles/m5_mlx_balanced.env \
  -f docker-compose.yml -f docker-compose.dev.yml up -d --build --no-deps \
  worker api pipeline frontend ingress
docker compose exec -T worker python scripts/worker_healthcheck.py
```

M5 conservative baseline:
```bash
STARTUP_PURGE_DERIVED=false docker compose --env-file .env --env-file env/profiles/m5_conservative.env \
  -f docker-compose.yml -f docker-compose.dev.yml up -d --build \
  inference worker api pipeline frontend ingress
```

Desktop balanced:
```bash
STARTUP_PURGE_DERIVED=false docker compose --env-file .env --env-file env/profiles/desktop_balanced.env \
  -f docker-compose.yml -f docker-compose.dev.yml up -d --build \
  inference worker api pipeline frontend ingress
```

Interpretation rules:
- the M5 MLX profiles are preferred opt-in performance profiles for M5 Pro 64GB hosts, not default policy
- MLX-LM must bind to localhost on the Mac host; do not expose it publicly for normal local use
- the host-Ollama helper path is archived and no longer supported as an active workflow
- host MLX is explicit opt-in and does not replace the default Docker `inference` workflow
- Docker `inference` must remain stopped while host MLX is active
- if host MLX-LM is unreachable or the required model is missing from `/v1/models`, the worker healthcheck fails fast

### Queue-aware timeout math (why conservative timeout is high)

When `WORKER_CONCURRENCY=3` and `OLLAMA_NUM_PARALLEL=1`, three workers can enqueue
requests at once but only one is processed immediately. Timeout must cover:
- waiting behind earlier requests in Ollama's internal queue, plus
- generation time of the current request.

Recommended split on constrained hosts:
- segmentation timeout higher (read-heavy, long TTFT),
- summary/topics timeout lower (write-heavy, fail faster if stalled).

Because this is an infrastructure queueing effect, concurrency control is handled
at the inference service layer (`OLLAMA_NUM_PARALLEL`) rather than with model locks
in application code.

## A/B Runtime Profile Evaluation (270M-only, staging-local)

This runbook evaluates `conservative` vs `balanced` runtime profiles under the
same 270M model.

1) One-time setup for 270M custom model in Ollama:
```bash
./scripts/setup_ollama_270m.sh /models/gemma-3-270m-it-Q4_K_M.gguf
```

2) Run Arm A (control, conservative):
```bash
LOCAL_AI_BACKEND=http LOCAL_AI_HTTP_MODEL=gemma-3-270m-custom \
  LOCAL_AI_HTTP_PROFILE=conservative WORKER_CONCURRENCY=3 WORKER_POOL=prefork \
  STARTUP_PURGE_DERIVED=false docker compose -f docker-compose.yml -f docker-compose.dev.yml \
  up -d --build inference worker api pipeline
./scripts/run_ab_eval.sh --arm A --catalog-file experiments/ab_catalogs_v1.txt --run-id A_run1
python scripts/collect_ab_results.py --run-id A_run1
```

3) Run Arm B (treatment, balanced):
```bash
LOCAL_AI_BACKEND=http LOCAL_AI_HTTP_MODEL=gemma-3-270m-custom \
  LOCAL_AI_HTTP_PROFILE=balanced WORKER_CONCURRENCY=3 WORKER_POOL=prefork \
  STARTUP_PURGE_DERIVED=false docker compose -f docker-compose.yml -f docker-compose.dev.yml \
  up -d --build inference worker api pipeline
./scripts/run_ab_eval.sh --arm B --catalog-file experiments/ab_catalogs_v1.txt --run-id B_run1
python scripts/collect_ab_results.py --run-id B_run1
```

4) Score gates and generate report:
```bash
python scripts/score_ab_results.py \
  --runs A_run1,B_run1 \
  --queue-wait-p95-minutes <PROM_QUEUE_WAIT_P95_MINUTES> \
  --search-p95-regression-pct <SEARCH_P95_REGRESSION_PCT>
```

5) Optional blinded manual review scoring:
- The former blind-pack generator has been retired from the active `scripts/` surface.
- Its implementation remains under `archive/scripts/` as historical experiment reference only, not as a supported fallback command.
- If you already have `manual_review_blind_v1.csv` and `manual_review_key_v1.csv`, re-run scorer with manual inputs:
```bash
python scripts/score_ab_results.py \
  --runs A_run1,B_run1 \
  --queue-wait-p95-minutes <PROM_QUEUE_WAIT_P95_MINUTES> \
  --search-p95-regression-pct <SEARCH_P95_REGRESSION_PCT> \
  --manual-review-csv experiments/results/manual_review_blind_v1.csv \
  --manual-review-key-csv experiments/results/manual_review_key_v1.csv
```

Artifacts:
- `experiments/results/<run_id>/tasks.jsonl`
- `experiments/results/<run_id>/ab_rows.csv`
- `experiments/results/<run_id>/ab_rows.json`
- `experiments/results/ab_report_v1.md`

## Opt-in Model-Selection Experiment (Gemma 4, non-default)

Model-selection experiments are allowed as explicit local experiments as long as
they do not change the default runtime policy.

Current policy remains unchanged:
- runtime defaults stay 270M-only (`LOCAL_AI_HTTP_MODEL=gemma-3-270m-custom`);
- baseline-valid regression guardrails still compare Gemma 3 runs against the
  checked-in Gemma 3 baseline expectation;
- Gemma 4 evaluation is diagnostic only and can at most justify a future opt-in
  runtime profile follow-up.

Recommended control/treatment shape:
- Control: `gemma-3-270m-custom`
- Treatment: first probe `gemma4:e2b`
- Only probe `gemma4:e4b` if you are explicitly testing a higher-risk candidate
  order and you still keep the same Docker memory cap for both arms.

1) Probe the candidate before any A/B or pipeline benchmark:
```bash
python scripts/probe_local_model_candidate.py \
  --candidate gemma4:e2b \
  --output-dir experiments/results/model_probes
```

If you explicitly want a second candidate in the same ordered probe:
```bash
python scripts/probe_local_model_candidate.py \
  --candidate gemma4:e2b \
  --candidate gemma4:e4b \
  --output-dir experiments/results/model_probes
```

The probe writes:
- `experiments/results/model_probes/<run_id>/probe_result.json`

2) Run model-selection A/B with fixed runtime settings and a fixed catalog set.

Arm A (control):
```bash
LOCAL_AI_BACKEND=http LOCAL_AI_HTTP_MODEL=gemma-3-270m-custom \
  LOCAL_AI_HTTP_PROFILE=conservative WORKER_CONCURRENCY=3 WORKER_POOL=prefork \
  STARTUP_PURGE_DERIVED=false docker compose -f docker-compose.yml -f docker-compose.dev.yml \
  up -d --build inference worker api pipeline
./scripts/run_ab_eval.sh --arm A --catalog-file experiments/ab_catalogs_v1.txt --run-id gemma4_ab_control --arm-model gemma-3-270m-custom
python scripts/collect_ab_results.py --run-id gemma4_ab_control
```

Restart the stack before Arm B so queue state and warm-model effects do not leak
between arms.

Arm B (treatment):
```bash
LOCAL_AI_BACKEND=http LOCAL_AI_HTTP_MODEL=gemma4:e2b \
  LOCAL_AI_HTTP_PROFILE=conservative WORKER_CONCURRENCY=3 WORKER_POOL=prefork \
  STARTUP_PURGE_DERIVED=false docker compose -f docker-compose.yml -f docker-compose.dev.yml \
  up -d --build inference worker api pipeline
./scripts/run_ab_eval.sh --arm B --catalog-file experiments/ab_catalogs_v1.txt --run-id gemma4_ab_treatment --arm-model gemma4:e2b
python scripts/collect_ab_results.py --run-id gemma4_ab_treatment
```

3) Score the A/B run with model-aware artifacts:
```bash
python scripts/score_ab_results.py \
  --runs gemma4_ab_control,gemma4_ab_treatment \
  --queue-wait-p95-minutes <PROM_QUEUE_WAIT_P95_MINUTES> \
  --search-p95-regression-pct <SEARCH_P95_REGRESSION_PCT>
```

The scorer now preserves arm identity from `run_config.json`:
- `experiments/results/<run_id>/run_config.json`
- `experiments/results/ab_score_<control>_<treatment>.json`
- `experiments/results/ab_report_v1.md`

4) Run paired promotion-grade pipeline profiles only with tracked manifests.

Do not substitute diagnostic captures for the pass/fail procedure: pairwise
comparison rejects non-baseline-valid arms. Each arm must finish with terminal
`run_manifest.json` evidence showing `baseline_valid=true`.

Default is `false` for staged rollout.

### Trigger one catalog
```bash
curl -X POST "http://localhost:8000/votes/<CATALOG_ID>" \
  -H "X-API-Key: dev_secret_key_change_me"
```

Force run (bypasses feature-flag gate and high-confidence LLM idempotency):
```bash
curl -X POST "http://localhost:8000/votes/<CATALOG_ID>?force=true" \
  -H "X-API-Key: dev_secret_key_change_me"
```

Poll:
```bash
curl "http://localhost:8000/tasks/<TASK_ID>" \
  -H "X-API-Key: dev_secret_key_change_me"
```

### Expected task result counters
- `processed_items`: items sent to the extractor
- `updated_items`: items persisted with new vote/outcome data
- `skipped_items`: items intentionally not processed or not persisted
- `failed_items`: extraction/parse failures
- `skip_reasons`: reason histogram, commonly:
  - `trusted_source` (`manual`/`legistar` source preserved)
  - `existing_result` (non-unknown result already present)
  - `already_high_confidence` (idempotency for prior LLM extraction)
  - `insufficient_text` (below minimum context threshold)
  - `low_confidence`
  - `unknown_no_tally`

### Source hierarchy (non-negotiable)
- `manual > legistar > llm_extracted`
- LLM extraction never overwrites trusted vote sources.

## Re-extraction + regeneration

Canonical batch hydration:
- `docker compose run --rm pipeline python run_pipeline.py` now performs:
  - extraction / NLP backfill
  - agenda segmentation backfill
  - summary hydration backfill
- This is the preferred way to repair broad local missing-summary backlogs after crawl/extraction succeeds.

Staged city hydration:
- For large legacy backlogs, prefer the staged hydrator instead of waiting on one full-corpus run:
```bash
docker compose run --rm pipeline python /app/scripts/staged_hydrate_cities.py --city hayward --city sunnyvale --city berkeley --segment-limit 25 --summary-limit 25 --segment-workers 2
docker compose run --rm pipeline python /app/scripts/staged_hydrate_cities.py --city cupertino --segment-limit 25 --summary-limit 25 --segment-workers 2
docker compose run --rm pipeline python /app/scripts/staged_hydrate_cities.py --city san_mateo --segment-limit 25 --summary-limit 25 --segment-workers 2
```
- The staged hydrator runs:
  - before snapshot
  - one bounded segmentation chunk
  - one bounded city summary pass
  - after snapshot / chunk delta
- Useful controls:
  - `--segment-limit`: max catalogs selected for one segmentation chunk
  - `--summary-limit`: max catalogs selected for one summary pass
  - `--segment-workers`: parent-side subprocess orchestration width
  - `--resume-after-id`: resume from the next catalog ID
  - `--max-chunks`: stop after a fixed number of chunks
- Use this when backlog size is skewed heavily toward one city and you need checkpointable progress with earlier summaries.
- Important operational note:
  - summary fanout can be much larger than the segmentation slice because one chunk can unlock many previously blocked city summaries
  - a single chunk can therefore spend more time in summary hydration than in segmentation
- Safe worker defaults:
  - HTTP inference (`LOCAL_AI_BACKEND=http`) defaults to `2` parent-side segmentation workers
  - guarded in-process LocalAI clamps staged segmentation back to `1`
- Resume example:
```bash
docker compose run --rm pipeline python /app/scripts/staged_hydrate_cities.py --city san_mateo --segment-limit 25 --summary-limit 25 --segment-workers 2 --resume-after-id 2500 --max-chunks 1
```
- Repeated bounded-run example:
```bash
docker compose run --rm pipeline python /app/scripts/staged_hydrate_cities.py --city hayward --city sunnyvale --city berkeley --city cupertino --city san_mateo --segment-limit 50 --summary-limit 50 --segment-workers 2 --max-chunks 50 --repeat-until-idle
```
  - Use this when you want the helper to keep launching fresh 50-chunk passes until the selected city backlog goes idle, without wrapping it in an external shell loop.
- Summary-stage troubleshooting:
  - per-catalog summary failures are partial, not all-or-nothing; the chunk continues and increments `error`
  - `LOCAL_AI_HTTP_TIMEOUT_SUMMARY_SECONDS` is the primary timeout knob when summary hydration stalls on the HTTP inference path
  - `embed_catalog_task.dispatch_failed ... Authentication required` is downstream semantic hydration noise; it does not roll back summaries that were already written

### Re-extract one catalog
- UI: Full Text tab -> **Re-extract text**
- API: `POST /extract/{catalog_id}?force=true&ocr_fallback=true`

### Derived-state meaning
- `stale`: derived field hash does not match its current governing source hash
- `not generated yet`: derived field is absent
- `blocked_low_signal`: source text quality below reliability gate
- `blocked_ungrounded` (summary): generated claims not sufficiently supported by source text
- Agenda segmentation status:
  - `agenda_segmentation_status=null`: segmentation has not been attempted yet
  - `agenda_segmentation_status=empty`: attempted, but no substantive agenda items were detected
  - `agenda_segmentation_status=failed`: attempted, but task errored and is eligible for retry

Summary format:
- Stored and displayed as plain text in sectioned decision-brief format (no Markdown rendering):
  - `BLUF:`
  - `Why this matters:`
  - `Top actions:`
  - `Potential impacts:`
  - `Unknowns:`

Agenda summary contract:
- For `Document.category == "agenda"`, summaries are derived from segmented agenda items (Structured Agenda) to avoid drift.
- Agenda summary freshness is keyed to `agenda_items_hash`; agendas with `agenda_segmentation_status=empty` use deterministic empty-agenda summaries keyed to `content_hash`; non-agenda summary freshness also stays keyed to `content_hash`.
- For non-agenda minutes in maintenance backfills, deterministic fallback summaries are deliberately low-claim and content-hash keyed when the provider returns an empty response payload.
- `POST /summarize/{catalog_id}` allows that deterministic empty-agenda summary path before the low-signal text gate when segmentation reached the terminal `empty` state.
- Agenda summary input uses structured fields (`title`, `description`, `classification`, `result`, `page_number`) and is hard-capped for context safety.
- If input is truncated for context budget, summary output discloses partial coverage (`first N of M agenda items`) in `Unknowns`.
- If an agenda has not been segmented yet, summary generation returns `not_generated_yet` and prompts you to segment first; if segmentation completed with `empty`, summary generation stores the deterministic empty-agenda summary.
- If model output is too short/noncompliant/ungrounded, the system falls back to deterministic decision-brief output.
- Existing catalogs do not update retroactively. Re-run both steps after tuning:
  - `POST /segment/{catalog_id}?force=true`
  - `POST /summarize/{catalog_id}?force=true`

Search behavior:
- `/search` returns meeting records only by default.
- To include agenda items as independent search hits, enable the UI toggle (**Agenda Items: On**) or set `include_agenda_items=true`.
- The UI defaults to sorting by date (newest first). Sorting requires `date` to be configured as a sortable attribute in Meilisearch.
  If you changed indexing logic or rebuilt the index from scratch, run `python reindex_only.py` to reapply settings.
- Meeting hits now include truncation observability fields:
  - `content_truncated` (boolean)
  - `original_content_chars` (int)
  - `indexed_content_chars` (int)
  Use these to identify search misses caused by indexed-content limits.

Frontend security headers:
- Next.js now emits security headers for all routes, including a CSP rollout mode.
- Default is report-only CSP; enforce mode requires:
  - `NEXT_CSP_ENFORCE=true`

### Diagnosing date sorting
If Newest/Oldest/Relevance look identical, treat it as a diagnostics problem first (don’t guess).

1. Reapply Meilisearch settings + reindex:
```bash
docker compose run --rm pipeline python reindex_only.py
```

2. Print evidence for all sort modes:
```bash
docker compose run --rm pipeline python diagnose_search_sort.py --query zoning --limit 10
```

Notes:
- In Docker, the script uses `http://api:8000` by default.
- On host, use `--base-url http://localhost:8000`.
- If sort order is still wrong after `reindex_only.py`, inspect `/search` sort handling and current Meilisearch index settings.

Segmentation noise suppression:
- Agenda segmentation suppresses common participation template blocks (teleconference/COVID/ADA/how-to-join instructions).
- If you have old segmented items that include boilerplate, re-segment the catalog after upgrading.

Extracted text normalization:
- After extraction, we postprocess text to reduce common artifacts like spaced-letter ALLCAPS
  (`P R O C L A M A T I O N` -> `PROCLAMATION`). This improves both summaries and topics.
- Some PDFs also extract ALLCAPS headers as small chunks (for example `ANN OT AT ED` or `B ER K EL EY`).
  This is also fixed during extraction-time postprocessing, but you must **re-extract** a catalog to apply it
  to already-stored content.
- Optional extraction tuning (off by default) for kerning-heavy PDFs:
  - `TIKA_PDF_SPACING_TOLERANCE`
  - `TIKA_PDF_AVG_CHAR_TOLERANCE`
- Optional LLM escalation (off by default) if deterministic repair still leaves implausible lines:
  - `TEXT_REPAIR_ENABLE_LLM_ESCALATION=true`
  - `TEXT_REPAIR_LLM_MAX_LINES_PER_DOC=10`
  - `TEXT_REPAIR_MIN_IMPLAUSIBILITY_SCORE=0.65`

Topic tagging notes:
- Per-catalog topics use TF-IDF over a bounded, same-city corpus.
- If only 1 document has extracted text (common right after startup purge), topics may be low-signal,
  but regeneration should still complete (no crashes).

### Derived status endpoint
- `GET /catalog/{catalog_id}/derived_status`
- Includes stale flags, blocked reasons, not-generated flags, and agenda segmentation status/count.

## Startup purge (dev)
When enabled, startup clears derived data for deterministic local testing.

Env controls:
- `STARTUP_PURGE_DERIVED=true|false`
- `APP_ENV=dev` (non-dev runs are blocked unless override is explicitly set)

Behavior:
- lock-protected purge (only one service executes during startup wave)
- preserves source ingest records
- extracted text (`Catalog.content`) is cleared, so Full Text will show **Not extracted yet** until re-extraction runs

## Observability quick checks

Targets should be UP:
- `town_council_monitor`
- `town_council_api`
- `town_council_worker`
- `postgres_exporter`
- `redis_exporter`
- `cadvisor`

Check:
- After starting the service-scoped development overlay above, inspect
  Prometheus targets at
  [http://localhost:9090/targets](http://localhost:9090/targets).

## Code scanning hygiene
- Keep captured portal snapshots and fixtures out of runtime source roots when possible.
- If a fixture triggers a scanner result but is not executable code, move it under `tests/` or explicitly exclude that fixture path in scanner configuration.

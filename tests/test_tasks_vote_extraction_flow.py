from datetime import date
import json
from types import SimpleNamespace
from unittest.mock import MagicMock

import pytest
from sqlalchemy.orm import sessionmaker

from pipeline import indexer, llm, task_runtime, tasks
from pipeline.inference_provider_contract import InferenceProvider
from pipeline.models import AgendaItem, Catalog, Document, Event, Place


MEETING_CONTENT = (
    "Budget Amendment. The council considered the revised allocation. "
    "A motion was made and seconded. The motion passed by a vote of five to zero. "
) * 5


def _seed_vote_catalog(db_session, *, catalog_id: int, include_agenda_item: bool) -> AgendaItem | None:
    place = Place(
        name=f"vote-place-{catalog_id}",
        state="CA",
        ocd_division_id=f"ocd-division/country:us/state:ca/place:vote-{catalog_id}",
    )
    event = Event(
        ocd_id=f"ocd-event/vote-{catalog_id}",
        place=place,
        name="City Council",
        record_date=date(2026, 1, 10),
    )
    catalog = Catalog(
        id=catalog_id,
        url_hash=f"vote-{catalog_id}",
        content=MEETING_CONTENT,
        filename=f"vote-{catalog_id}.pdf",
    )
    document = Document(
        place=place,
        event=event,
        catalog=catalog,
        category="minutes",
    )
    agenda_item = None
    if include_agenda_item:
        agenda_item = AgendaItem(
            ocd_id=f"ocd-agenda-item/vote-{catalog_id}",
            event=event,
            catalog=catalog,
            order=1,
            title="Budget Amendment",
            description="Approve the revised allocation",
            classification="Agenda Item",
        )
    db_session.add_all([place, event, catalog, document])
    if agenda_item is not None:
        db_session.add(agenda_item)
    db_session.commit()
    return agenda_item


def _patch_task_session(mocker, shared_engine) -> None:
    mocker.patch.object(
        task_runtime,
        "task_session",
        return_value=sessionmaker(bind=shared_engine)(),
    )


def _patch_vote_provider(mocker) -> MagicMock:
    vote_provider = MagicMock(spec=InferenceProvider)
    vote_provider.generate_json.return_value = json.dumps(
        {
            "outcome_label": "passed",
            "confidence": 0.96,
            "motion_text": "Approve the revised allocation",
            "vote_tally_raw": "5-0",
            "yes_count": 5,
            "no_count": 0,
            "abstain_count": 0,
            "absent_count": 0,
            "evidence_snippet": "The motion passed by a vote of five to zero.",
        }
    )
    mocker.patch.object(llm, "get_runtime_provider", return_value=vote_provider)
    return vote_provider


def _patch_meilisearch_client(mocker, *, failure: Exception | None = None) -> MagicMock | None:
    if failure is not None:
        mocker.patch.object(indexer.meilisearch, "Client", side_effect=failure)
        return None
    search_client = MagicMock()
    search_client.index.return_value.delete_documents.return_value = SimpleNamespace(
        task_uid=29
    )
    search_client.wait_for_task.return_value = SimpleNamespace(
        status="succeeded",
        error=None,
    )
    mocker.patch.object(indexer.meilisearch, "Client", return_value=search_client)
    return search_client


@pytest.fixture
def vote_extraction(mocker, db_session, shared_engine):
    agenda_item = _seed_vote_catalog(db_session, catalog_id=99, include_agenda_item=True)
    _patch_task_session(mocker, shared_engine)
    provider = _patch_vote_provider(mocker)
    _patch_meilisearch_client(mocker)
    return agenda_item, provider


@pytest.mark.parametrize(
    ("label", "confidence"),
    [
        ("not approved", 0.96),
        ("not adopted", 0.96),
        ("not approved unanimously", 0.96),
        (False, 0.96),
        (0, 0.96),
        ("approved", "NaN"),
        ("passed", "Infinity"),
        ("passed", "-Infinity"),
        ("not adopted", "NaN"),
        ("not approved", "Infinity"),
    ],
)
def test_invalid_vote_cannot_replace_stored_evidence(vote_extraction, db_session, label, confidence):
    agenda_item, provider = vote_extraction
    prior_votes = {"source": "llm_extracted", "outcome_label": "failed", "confidence": 0.88}
    agenda_item.result = "Failed"
    agenda_item.votes = prior_votes
    db_session.commit()
    provider.generate_json.return_value = json.dumps(
        {"outcome_label": label, "confidence": confidence, "yes_count": 5, "no_count": 0}
    )

    counters = tasks.extract_votes_task.run(agenda_item.catalog_id, force=True)

    db_session.refresh(agenda_item)
    assert agenda_item.result == "Failed"
    assert agenda_item.votes == prior_votes
    assert counters["failed_items"] == 1
    assert counters["updated_items"] == 0


@pytest.mark.parametrize(
    ("label", "expected"),
    [("approved unanimously", "Passed"), ("did not pass", "Failed"), ("unknown", "Unknown")],
)
def test_supported_vote_outcomes_retain_the_tally(vote_extraction, db_session, label, expected):
    agenda_item, provider = vote_extraction
    yes_count = 5 if expected == "Passed" else 1
    provider.generate_json.return_value = json.dumps(
        {"outcome_label": label, "confidence": 0.96, "yes_count": yes_count, "no_count": 5 - yes_count}
    )

    counters = tasks.extract_votes_task.run(agenda_item.catalog_id, force=True)

    db_session.refresh(agenda_item)
    assert counters["updated_items"] == 1
    assert agenda_item.result == expected
    assert agenda_item.votes["outcome_label"] == expected.lower()
    assert agenda_item.votes["yes_count"] == yes_count


@pytest.mark.parametrize("source", ["manual", "legistar"])
def test_forced_vote_extraction_preserves_trusted_evidence(vote_extraction, db_session, source):
    agenda_item, _ = vote_extraction
    prior_votes = {"source": source, "outcome_label": "failed"}
    agenda_item.votes = prior_votes
    agenda_item.result = "Failed"
    agenda_item.raw_history = "Original motion failed."
    agenda_item.legistar_matter_id = 42
    db_session.commit()

    counters = tasks.extract_votes_task.run(agenda_item.catalog_id, force=True)

    db_session.refresh(agenda_item)
    assert counters["skip_reasons"] == {"trusted_source": 1}
    assert agenda_item.result == "Failed"
    assert agenda_item.votes == prior_votes
    assert agenda_item.raw_history == "Original motion failed."
    assert agenda_item.legistar_matter_id == 42


def test_extract_votes_task_runs_and_returns_counters(mocker, db_session, shared_engine):
    agenda_item = _seed_vote_catalog(db_session, catalog_id=99, include_agenda_item=True)
    _patch_task_session(mocker, shared_engine)
    _patch_vote_provider(mocker)
    search_client = _patch_meilisearch_client(mocker)

    vote_result = tasks.extract_votes_task.run(99, force=True)

    assert vote_result["status"] == "complete"
    assert vote_result["processed_items"] == 1
    assert vote_result["updated_items"] == 1
    db_session.refresh(agenda_item)
    assert agenda_item.result == "Passed"
    assert agenda_item.votes["source"] == "llm_extracted"
    assert search_client is not None
    assert search_client.index.return_value.add_documents.called


def test_extract_votes_task_requires_segmented_items(mocker, db_session, shared_engine):
    _seed_vote_catalog(db_session, catalog_id=88, include_agenda_item=False)
    _patch_task_session(mocker, shared_engine)
    _patch_vote_provider(mocker)

    vote_result = tasks.extract_votes_task.run(88, force=True)

    assert vote_result["status"] == "not_generated_yet"
    assert "Run segmentation first" in vote_result["reason"]


def test_extract_votes_task_returns_disabled_when_feature_is_off(mocker, db_session, shared_engine):
    _seed_vote_catalog(db_session, catalog_id=77, include_agenda_item=True)
    _patch_task_session(mocker, shared_engine)
    vote_provider = _patch_vote_provider(mocker)

    vote_result = tasks.extract_votes_task.run(77, force=False)

    assert vote_result["status"] == "disabled"
    assert "Vote extraction is disabled" in vote_result["reason"]
    vote_provider.generate_json.assert_not_called()


def test_extract_votes_task_keeps_success_when_reindex_fails(mocker, db_session, shared_engine):
    agenda_item = _seed_vote_catalog(db_session, catalog_id=66, include_agenda_item=True)
    _patch_task_session(mocker, shared_engine)
    _patch_vote_provider(mocker)
    _patch_meilisearch_client(mocker, failure=ConnectionError("search unavailable"))

    vote_result = tasks.extract_votes_task.run(66, force=True)

    assert vote_result["status"] == "complete"
    assert vote_result["updated_items"] == 1
    db_session.refresh(agenda_item)
    assert agenda_item.result == "Passed"

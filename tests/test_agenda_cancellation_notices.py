from datetime import date
from contextlib import nullcontext
import gzip
import json
import logging
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import MagicMock, Mock

import pytest
import requests
from sqlalchemy import create_engine
from sqlalchemy.orm import Session

from pipeline.agenda_extraction_fallback import run_agenda_extraction_pipeline
from pipeline.agenda_resolver import resolve_agenda_items
from pipeline.agenda_resolver_contracts import AgendaExtractor
from pipeline.agenda_service import AgendaReplacementInconclusiveError, persist_agenda_items
from pipeline.extractor import inject_page_markers
from pipeline import agenda_segmentation_maintenance, agenda_worker, indexer, llm, task_runtime, tasks
from pipeline.models import AgendaItem, Catalog, Document, Event, Place
from pipeline.task_agenda_segmentation import run_segment_agenda_task_family


SAMPLE_PATH = Path(__file__).resolve().parents[1] / "experiments/results/agenda_boundary_2026_10_18.json.gz"
CANCELLATION_CATALOG_IDS = (6530, 6961, 8733, 8769)
INVENTED_PROVIDER_BUSINESS = "Approve the annual park improvement budget (Page 1) - Adopt the budget."
NOTICE_HEADER = "[PAGE 1]\nCANCELLATION NOTICE\nMEETING CANCELED\n"
BUSINESS_TITLE = "Approve the annual park improvement budget"


@pytest.fixture(params=CANCELLATION_CATALOG_IDS)
def cancellation_text(request: pytest.FixtureRequest) -> str:
    with gzip.open(SAMPLE_PATH, "rt", encoding="utf-8") as sample_stream:
        sample = json.load(sample_stream)
    return next(document["content"] for document in sample["documents"] if document["catalog_id"] == request.param)


@pytest.mark.parametrize("provider_output", [None, INVENTED_PROVIDER_BUSINESS])
@pytest.mark.parametrize("page_footer", ["", "Page 1 of 1"])
def test_cancellation_only_source_produces_no_agenda_items(
    cancellation_text: str, provider_output: str | None, page_footer: str,
) -> None:
    agenda_items = run_agenda_extraction_pipeline(
        text=f"{cancellation_text}\n{page_footer}",
        raw_provider_content=provider_output,
        mode="balanced",
        logger=logging.getLogger(__name__),
    )

    assert agenda_items == []


@pytest.fixture
def legistar_http(monkeypatch: pytest.MonkeyPatch) -> None:
    def response_for_url(_session: requests.Session, url: str, **_kwargs: object) -> requests.Response:
        payload = [{"EventId": 42, "EventInSiteURL": "https://example.org/meeting"}]
        if url.endswith("/EventItems"):
            payload = [{"EventItemTitle": title, "EventItemMatterId": matter_id} for matter_id, title in (
                (10840, BUSINESS_TITLE), (10837, "Review transportation funding"), (10844, "Adopt the zoning amendment"),
            )]
        response = requests.Response()
        response.status_code = 200
        response._content = json.dumps(payload).encode()
        return response

    monkeypatch.setattr(requests.Session, "get", response_for_url)


def resolve_source(source: str) -> dict[str, object]:
    catalog = Catalog(content=source, location="meeting.pdf")
    event = Event(place=Place(legistar_client="cancellation-regression"), record_date=date(2026, 10, 19), source_url="https://example.org/meeting")
    document = Document(catalog=catalog, event=event)
    local_ai = Mock(spec=AgendaExtractor)
    local_ai.extract_agenda.return_value = [{"title": BUSINESS_TITLE}]
    with Session(create_engine("sqlite:///:memory:")) as session:
        return resolve_agenda_items(session, catalog, document, local_ai)


def test_cancellation_source_overrides_unrelated_legistar_rows(cancellation_text: str, legistar_http: None) -> None:
    resolved = resolve_source(cancellation_text)

    assert resolved["items"] == []
    assert resolved["llm_fallback_invoked"] is False


@pytest.mark.parametrize("source", [
    f"{NOTICE_HEADER}\nREGULAR MEETING AGENDA\n\n{BUSINESS_TITLE}",
    f"{NOTICE_HEADER}\n[PAGE 2]\nREGULAR MEETING AGENDA\n\n{BUSINESS_TITLE}",
    f"{NOTICE_HEADER}\n1. {BUSINESS_TITLE}\nRecommendation: Adopt the budget.",
    f"{NOTICE_HEADER}\n{BUSINESS_TITLE}\nRecommendation: Adopt the budget.",
    f"{NOTICE_HEADER}\n25-0123 {BUSINESS_TITLE}",
    f"[PAGE 1]\nCANCELLATION NOTICE\n\n{BUSINESS_TITLE}",
])
def test_mixed_or_ambiguous_cancellation_keeps_business(source: str, legistar_http: None) -> None:
    agenda_items = run_agenda_extraction_pipeline(
        text=source, raw_provider_content=None, mode="balanced", logger=logging.getLogger(__name__),
    )

    assert any(BUSINESS_TITLE in str(agenda["title"]) for agenda in agenda_items)
    resolved = resolve_source(source)
    assert resolved["source_used"] == "legistar"
    assert any(agenda["title"] == BUSINESS_TITLE for agenda in resolved["items"])


@pytest.mark.parametrize("empty_attachment", ["", " \n\t"])
@pytest.mark.parametrize("entrypoint", ["provider", "resolver"])
def test_unreadable_attachment_does_not_cancel_the_packet(
    empty_attachment: str, entrypoint: str, legistar_http: None,
) -> None:
    source = f"{NOTICE_HEADER}The next meeting will be announced.\n[PAGE 2]\n{empty_attachment}"
    if entrypoint == "resolver":
        agenda_items = resolve_source(source)["items"]
    else:
        agenda_items = run_agenda_extraction_pipeline(
            text=source, raw_provider_content=INVENTED_PROVIDER_BUSINESS,
            mode="balanced", logger=logging.getLogger(__name__),
        )

    assert any(agenda["title"] == BUSINESS_TITLE for agenda in agenda_items)


@pytest.mark.parametrize("page_marker", [
    "[PAGE 2]", "Page 2", "[PAGE 0]", "Page 0", "Page 1 of 2", "PAGE 2 OF 2", "Page 1 of 0", "Page 2 of 1",
])
@pytest.mark.parametrize("entrypoint", ["provider", "resolver"])
def test_incomplete_page_evidence_cannot_confirm_a_cancellation(
    page_marker: str, entrypoint: str, legistar_http: None,
) -> None:
    source = f"{page_marker}\nCANCELLATION NOTICE\nMEETING CANCELED\nThe next meeting will be announced."
    if entrypoint == "resolver":
        agenda_items = resolve_source(source)["items"]
    else:
        agenda_items = run_agenda_extraction_pipeline(
            text=source, raw_provider_content=INVENTED_PROVIDER_BUSINESS,
            mode="balanced", logger=logging.getLogger(__name__),
        )

    assert any(agenda["title"] == BUSINESS_TITLE for agenda in agenda_items)


@pytest.fixture
def stored_agenda(db_session: Session) -> tuple[Catalog, Document]:
    place = Place(name="Test City", state="CA", ocd_division_id="cancellation-test")
    event = Event(name="Council meeting", place=place)
    catalog = Catalog(content=f"{NOTICE_HEADER}The next meeting will be announced.",
                      url_hash="cancellation-test", agenda_items_hash="stale-hash")
    document = Document(event=event, place=place, catalog=catalog, category="agenda")
    db_session.add_all([place, event, catalog, document])
    db_session.flush()
    db_session.add(AgendaItem(event_id=event.id, catalog_id=catalog.id, title="City of Test City"))
    db_session.commit()
    return catalog, document


@pytest.fixture
def backfill_catalogs(db_session: Session, stored_agenda: tuple[Catalog, Document]) -> tuple[Catalog, Catalog, Catalog]:
    catalog, document = stored_agenda
    catalog.content = "No agenda"
    catalog.agenda_segmentation_status = "failed"
    original = db_session.query(AgendaItem).filter_by(catalog_id=catalog.id).one()
    original.title = "Approve the bridge contract"
    cancellation = Catalog(content=f"{NOTICE_HEADER}The next meeting will be announced.", url_hash="batch-notice")
    business = Catalog(content="Council business: Approve the annual park improvement budget.", url_hash="batch-business")
    db_session.add_all([
        Document(catalog=cancellation, event_id=document.event_id, place_id=document.place_id, category="agenda"),
        Document(catalog=business, event_id=document.event_id, place_id=document.place_id, category="agenda"),
    ])
    db_session.commit()
    return catalog, cancellation, business


@pytest.mark.parametrize("protected", [
    {"votes": {"source": "manual"}}, {"votes": {"source": "legistar"}},
    {"raw_history": "Recorded vote"}, {"legistar_matter_id": 42},
])
@pytest.mark.parametrize("proposal", [[], [{"title": BUSINESS_TITLE}]])
def test_replacement_preserves_protected_rows(
    db_session: Session, stored_agenda: tuple[Catalog, Document], protected: dict, proposal: list[dict],
) -> None:
    catalog, document = stored_agenda
    document.page_count = 1
    row = AgendaItem(catalog_id=catalog.id, event_id=document.event_id, title="Prior business", **protected)
    db_session.add(row)
    db_session.commit()
    original_id = row.id
    with pytest.raises(AgendaReplacementInconclusiveError):
        persist_agenda_items(db_session, catalog.id, document.event_id, proposal)
    db_session.expire_all()
    retained = db_session.get(AgendaItem, original_id)
    assert {field: getattr(retained, field) for field in protected} == protected
    assert len(catalog.agenda_items) == 2
    assert catalog.agenda_items_hash == "stale-hash"


@pytest.mark.parametrize("owner", ["missing", "first", "second", "wrong", "old_row"])
def test_replacement_requires_one_matching_event(
    db_session: Session, stored_agenda: tuple[Catalog, Document], owner: str,
) -> None:
    catalog, document = stored_agenda
    other = Event(name="Special meeting", place=document.place)
    db_session.add(other)
    db_session.flush()
    event_id = document.event_id
    if owner == "missing":
        db_session.delete(document)
    elif owner in {"first", "second"}:
        db_session.add(Document(catalog_id=catalog.id, place_id=document.place_id, event_id=other.id))
    elif owner == "old_row":
        catalog.agenda_items[0].event_id = other.id
    if owner in {"wrong", "second"}:
        event_id = other.id
    db_session.commit()
    with pytest.raises(AgendaReplacementInconclusiveError):
        persist_agenda_items(db_session, catalog.id, event_id, [{"title": BUSINESS_TITLE}])
    db_session.expire_all()
    assert [row.title for row in catalog.agenda_items] == ["City of Test City"]
    assert catalog.agenda_items_hash == "stale-hash"


def test_two_links_to_same_event_allow_refresh(db_session: Session, stored_agenda: tuple[Catalog, Document]) -> None:
    catalog, document = stored_agenda
    db_session.add(Document(catalog_id=catalog.id, place_id=document.place_id, event_id=document.event_id))
    db_session.commit()
    persist_agenda_items(db_session, catalog.id, document.event_id, [{"title": BUSINESS_TITLE}])
    db_session.commit()
    assert [row.title for row in catalog.agenda_items] == [BUSINESS_TITLE]


@pytest.mark.parametrize(("mode", "preamble"), [("formfeed", False), ("div_page", False), ("div_page", True)])
def test_unreadable_attachment_prevents_clearing(
    db_session: Session, stored_agenda: tuple[Catalog, Document], mode: str, preamble: bool,
) -> None:
    catalog, document = stored_agenda
    notice = "MEETING CANCELED\nNOTICE OF CANCELLATION\nPage 1 of 1"
    pages = [notice, "<p></p>"]
    if mode == "div_page":
        pages = [notice, "", ""] if preamble else ["", *pages]
    catalog.content = inject_page_markers(pages, mode)
    with pytest.raises(AgendaReplacementInconclusiveError):
        persist_agenda_items(db_session, catalog.id, document.event_id, [])
    assert catalog.agenda_items_hash == "stale-hash"


@pytest.mark.parametrize("entrypoint", ["task", "task_wrapper", "worker", "maintenance"])
def test_empty_cancellation_clears_previously_stored_rows(
    db_session: Session, monkeypatch: pytest.MonkeyPatch, entrypoint: str, stored_agenda: tuple[Catalog, Document],
) -> None:
    catalog, document = stored_agenda
    document.page_count = 1
    db_session.commit()
    search_client = MagicMock()
    search_client.index.return_value.delete_documents.return_value = SimpleNamespace(task_uid=41)
    search_client.wait_for_task.return_value = SimpleNamespace(status="succeeded", error=None)
    monkeypatch.setattr(indexer.meilisearch, "Client", lambda *_args, **_kwargs: search_client)
    local_ai = Mock(spec=AgendaExtractor)
    local_ai.extract_agenda.return_value = []

    if entrypoint == "task":
        run_segment_agenda_task_family(db_session, catalog.id, local_ai=local_ai)
    elif entrypoint == "task_wrapper":
        monkeypatch.setattr(task_runtime, "task_session", lambda: Session(db_session.get_bind()))
        monkeypatch.setattr(llm, "LocalAI", lambda: local_ai)
        tasks.segment_agenda_task.run(catalog.id)
    elif entrypoint == "worker":
        monkeypatch.setattr(agenda_worker, "db_session", lambda: nullcontext(db_session))
        agenda_worker.segment_document_agenda(catalog.id)
    else:
        resolved = resolve_agenda_items(db_session, catalog, document, local_ai)
        agenda_segmentation_maintenance.persist_segmented_agenda(
            db_session, catalog=catalog, doc=document, items_data=resolved["items"],
        )

    db_session.refresh(catalog)
    assert db_session.query(AgendaItem).filter_by(catalog_id=catalog.id).all() == []
    assert catalog.agenda_segmentation_status == "empty"
    assert catalog.agenda_segmentation_item_count == 0
    assert catalog.agenda_items_hash != "stale-hash"


@pytest.mark.parametrize("proposed_items", [[], [{"title": " \n\t "}]])
@pytest.mark.parametrize("entrypoint", ["task", "task_wrapper", "worker", "maintenance"])
@pytest.mark.parametrize(("source", "page_count", "votes"), [
    ("No agenda", None, None),
    (NOTICE_HEADER, None, None),
    (f"{NOTICE_HEADER}The next meeting will be announced.\nPage 1 of 2", None, None),
    (f"{NOTICE_HEADER}Page 1 of 1", 2, None),
    (f"{NOTICE_HEADER}Page 1 of 1", 1, {"source": "manual"}),
])
def test_inconclusive_empty_extraction_preserves_existing_business(
    db_session: Session, monkeypatch: pytest.MonkeyPatch, entrypoint: str,
    stored_agenda: tuple[Catalog, Document], proposed_items: list[dict[str, object]], source: str,
    page_count: int | None, votes: dict | None,
) -> None:
    catalog, document = stored_agenda
    document.page_count = page_count
    catalog.content = source
    catalog.agenda_segmentation_status = "complete"
    catalog.agenda_segmentation_item_count = 1
    existing = db_session.query(AgendaItem).filter_by(catalog_id=catalog.id).one()
    existing.title = "Approve the bridge contract"
    existing.votes = votes
    db_session.commit()
    original_id = existing.id
    local_ai = Mock(spec=AgendaExtractor)
    local_ai.extract_agenda.return_value = proposed_items
    search_client = MagicMock()
    search_client.index.return_value.delete_documents.return_value = SimpleNamespace(task_uid=41)
    search_client.wait_for_task.return_value = SimpleNamespace(status="succeeded", error=None)
    monkeypatch.setattr(indexer.meilisearch, "Client", lambda *_args, **_kwargs: search_client)

    expectation = nullcontext() if entrypoint == "worker" else pytest.raises(RuntimeError, match="inconclusive")
    with expectation:
        if entrypoint == "task":
            run_segment_agenda_task_family(db_session, catalog.id, local_ai=local_ai)
        elif entrypoint == "task_wrapper":
            monkeypatch.setattr(task_runtime, "task_session", lambda: Session(db_session.get_bind()))
            monkeypatch.setattr(llm, "LocalAI", lambda: local_ai)
            tasks.segment_agenda_task.run(catalog.id)
        elif entrypoint == "worker":
            monkeypatch.setattr(agenda_worker, "db_session", lambda: nullcontext(db_session))
            monkeypatch.setattr(agenda_worker, "LocalAI", lambda: local_ai)
            agenda_worker.segment_document_agenda(catalog.id)
        else:
            agenda_segmentation_maintenance.persist_segmented_agenda(
                db_session, catalog=catalog, doc=document, items_data=proposed_items,
            )

    db_session.refresh(catalog)
    retained = db_session.query(AgendaItem).filter_by(catalog_id=catalog.id).one()
    assert (retained.id, retained.title) == (original_id, "Approve the bridge contract")
    assert retained.votes == votes
    assert catalog.agenda_items_hash == "stale-hash"
    if entrypoint in {"task_wrapper", "worker"}:
        assert catalog.agenda_segmentation_status == "failed"
        assert catalog.agenda_segmentation_item_count == 0
    else:
        assert catalog.agenda_segmentation_status == "complete"
        assert catalog.agenda_segmentation_item_count == 1


@pytest.mark.parametrize("segment_mode", ["normal", "maintenance"])
@pytest.mark.parametrize("proposed_items", [[], [{"title": " \n\t "}]])
def test_backfill_continues_after_inconclusive_extraction(
    db_session: Session, monkeypatch: pytest.MonkeyPatch, backfill_catalogs: tuple[Catalog, Catalog, Catalog],
    segment_mode: str, proposed_items: list[dict[str, object]],
) -> None:
    catalog, cancellation, business = backfill_catalogs
    original = db_session.query(AgendaItem).filter_by(catalog_id=catalog.id).one()
    original_id = original.id
    local_ai = Mock(spec=AgendaExtractor)
    local_ai.extract_agenda.side_effect = lambda source: proposed_items if source == "No agenda" else [{"title": BUSINESS_TITLE}]
    monkeypatch.setattr(agenda_worker, "LocalAI", lambda: local_ai)
    monkeypatch.setattr(llm, "LocalAI", lambda: local_ai)
    search_client = MagicMock()
    search_client.index.return_value.delete_documents.return_value = SimpleNamespace(task_uid=41)
    search_client.wait_for_task.return_value = SimpleNamespace(status="succeeded", error=None)
    monkeypatch.setattr(indexer.meilisearch, "Client", lambda *_args, **_kwargs: search_client)

    counts = agenda_worker.run_agenda_segmentation_workload(segment_mode=segment_mode)

    assert (counts["selected"], counts["failed"], counts["empty"], counts["complete"]) == (3, 1, 1, 1)
    db_session.expire_all()
    retained = db_session.query(AgendaItem).filter_by(catalog_id=catalog.id).one()
    assert (retained.id, retained.title) == (original_id, "Approve the bridge contract")
    assert catalog.agenda_items_hash == "stale-hash"
    assert catalog.agenda_segmentation_status == "failed"
    assert "inconclusive" in catalog.agenda_segmentation_error
    assert db_session.query(AgendaItem).filter_by(catalog_id=cancellation.id).all() == []
    assert cancellation.agenda_segmentation_status == "empty"
    assert db_session.query(AgendaItem).filter_by(catalog_id=business.id).one().title == BUSINESS_TITLE
    assert business.agenda_segmentation_status == "complete"

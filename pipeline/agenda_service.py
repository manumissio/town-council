from __future__ import annotations

from importlib import import_module
from typing import Final, Protocol, Sequence, TypedDict

from pipeline.agenda_extraction_pages import is_confirmed_single_page_cancellation
from pipeline.agenda_verification_model_access import (
    AgendaCatalogRecord,
    AgendaItemRecord,
    AgendaVerificationSession,
    agenda_document_links,
    build_agenda_item_record,
    delete_inspected_agenda_items,
    load_catalog_for_agenda_hash,
    lock_agenda_items,
)
from pipeline.summary_freshness import compute_agenda_items_hash


AGENDA_ITEM_ENTITY_TYPE: Final = "agendaitem"
AGENDA_ITEM_TITLE_MAX_CHARS: Final = 1000
INCONCLUSIVE_AGENDA_REPLACEMENT_ERROR: Final = (
    "Empty agenda extraction is inconclusive; existing agenda items were preserved."
)


class AgendaReplacementInconclusiveError(RuntimeError):
    """The proposed replacement cannot safely supersede stored business."""


class OcdIdGenerator(Protocol):
    def __call__(self, entity_type: str) -> str: ...


class AgendaItemPayload(TypedDict, total=False):
    order: int | None
    title: str
    description: str | None
    classification: str | None
    result: str | None
    page_number: int | None
    legistar_matter_id: int | None


def _check_replacement(
    catalog: AgendaCatalogRecord,
    existing: Sequence[AgendaItemRecord],
    page_counts: set[int],
    items_data: Sequence[AgendaItemPayload] | None,
) -> None:
    if any(
        row.votes is not None or row.raw_history is not None or row.legistar_matter_id is not None for row in existing
    ):
        raise AgendaReplacementInconclusiveError(
            "Agenda replacement is inconclusive; existing votes, history or matter links were preserved."
        )
    if not existing or any((agenda.get("title") or "").strip() for agenda in items_data or ()):
        return
    if not is_confirmed_single_page_cancellation(catalog.content or "", page_counts):
        raise AgendaReplacementInconclusiveError(INCONCLUSIVE_AGENDA_REPLACEMENT_ERROR)


def _generate_agenda_item_ocd_id() -> str:
    utils_module = import_module("pipeline.utils")
    generate_ocd_id: OcdIdGenerator = utils_module.generate_ocd_id
    return generate_ocd_id(AGENDA_ITEM_ENTITY_TYPE)


def persist_agenda_items(
    session: AgendaVerificationSession,
    catalog_id: int,
    event_id: int,
    items_data: Sequence[AgendaItemPayload] | None,
) -> list[AgendaItemRecord]:
    """
    Replace agenda rows for a catalog and return the newly created agenda items.
    """
    catalog = load_catalog_for_agenda_hash(session, catalog_id=catalog_id)
    links = agenda_document_links(session, catalog_id)
    existing = lock_agenda_items(session, catalog_id)
    if (
        catalog is None
        or {owner for owner, _ in links} != {event_id}
        or any(row.event_id != event_id for row in existing)
    ):
        raise AgendaReplacementInconclusiveError("Agenda replacement requires one matching meeting.")
    _check_replacement(catalog, existing, {count for _, count in links if count is not None}, items_data)
    if existing:
        delete_inspected_agenda_items(session, catalog_id, existing)

    created_items: list[AgendaItemRecord] = []
    for agenda_item_payload in items_data or ():
        title = " ".join((agenda_item_payload.get("title") or "").split())
        if not title:
            continue
        title = title[:AGENDA_ITEM_TITLE_MAX_CHARS]

        agenda_item = build_agenda_item_record(
            ocd_id=_generate_agenda_item_ocd_id(),
            event_id=event_id,
            catalog_id=catalog_id,
            order=agenda_item_payload.get("order"),
            title=title,
            description=agenda_item_payload.get("description"),
            classification=agenda_item_payload.get("classification"),
            result=agenda_item_payload.get("result"),
            page_number=agenda_item_payload.get("page_number"),
            legistar_matter_id=agenda_item_payload.get("legistar_matter_id"),
        )
        session.add(agenda_item)
        created_items.append(agenda_item)

    catalog.agenda_items_hash = compute_agenda_items_hash(created_items)

    return created_items

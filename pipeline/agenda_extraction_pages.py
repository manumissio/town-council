from __future__ import annotations

import re

from pipeline.agenda_extraction_diagnostics import AgendaExtractionStats
from pipeline.agenda_extraction_noise import is_noise_title, is_probable_person_name
from pipeline.agenda_extraction_parser import ITEM_FIELD_PATTERN, NUMBERED_LINE_PATTERN, RECORD_ID_PATTERN
from pipeline.agenda_text_heuristics import (
    is_contact_or_letterhead_noise,
    is_procedural_noise_title,
    looks_like_agenda_segmentation_boilerplate,
    looks_like_end_marker_line,
    normalize_spaces,
    should_stop_after_marker,
)


_PAGE_MARKER_RE = re.compile(r"\[PAGE\s+(\d+)\]", flags=re.IGNORECASE)
_INLINE_PAGE_HEADER_RE = re.compile(r"(?im)^.*\bPage\s+(\d+)\s*$")
_PAGE_TOTAL_RE = re.compile(r"\bPage\s+(\d+)\s+of\s+(\d+)\b", flags=re.IGNORECASE)
_NUMBERED_AGENDA_ITEM_AFTER_END_RE = re.compile(
    r"(?m)^\s*(?:item\s*)?#?\s*\d{1,2}(?:\.\d+)?[\.\):]\s+(.{6,400})$"
)
_LEGAL_TAIL_TITLE_RE = re.compile(r"\b(government code|notice was posted|ada accommodations?|accommodation)\b")
_CANCELLATION_NOTICE_HEADINGS = {"notice of cancellation", "cancellation notice", "cancellation notice - final"}
_CANCELED_MEETING_HEADINGS = {"meeting canceled", "meeting cancelled"}
_NOTICE_AGENDA_MASTHEADS = {"notice and agenda", "notice and agenda - final"}


def is_confirmed_single_page_cancellation(text: str, page_counts: set[int]) -> bool:
    # Older extractions could silently drop empty pages, leaving only [PAGE 1].
    if page_counts and page_counts != {1}:
        return False
    return bool(page_counts or _PAGE_TOTAL_RE.search(text)) and is_cancellation_only_notice(text)


def is_cancellation_only_notice(raw_text: str) -> bool:
    # Empty/OCR-less attachments still make a packet; text chunks discard them.
    page_markers = _page_markers(raw_text)
    if (
        len(_PAGE_MARKER_RE.findall(raw_text)) > 1
        or len(page_markers) > 1
        or any(page_number != 1 for _, page_number in page_markers)
        or any(int(page_number) != 1 or int(total) != 1 for page_number, total in _PAGE_TOTAL_RE.findall(raw_text))
    ):
        return False
    page_content = raw_text
    headings = {normalize_spaces(line).casefold() for line in page_content.splitlines() if line.strip()}
    if not headings.intersection(_CANCELLATION_NOTICE_HEADINGS) or not headings.intersection(_CANCELED_MEETING_HEADINGS):
        return False
    if any(pattern.search(page_content) for pattern in (NUMBERED_LINE_PATTERN, RECORD_ID_PATTERN, ITEM_FIELD_PATTERN)):
        return False
    # An explicit live agenda is stronger evidence than the cancellation attachment.
    return not any(re.search(r"\bagenda\b", heading) and heading not in _NOTICE_AGENDA_MASTHEADS for heading in headings)


def split_text_by_page_markers(raw_text: str) -> list[tuple[int, str]]:
    markers = _page_markers(raw_text)
    if not markers:
        return [(1, raw_text)]

    chunks: list[tuple[int, str]] = []
    for index, (start_position, page_number) in enumerate(markers):
        end_position = markers[index + 1][0] if index + 1 < len(markers) else len(raw_text)
        chunk = _PAGE_MARKER_RE.sub("", raw_text[start_position:end_position], count=1).strip()
        if chunk:
            chunks.append((page_number, chunk))
    return chunks or [(1, raw_text)]


def truncate_page_after_end_marker(
    page_content: str,
    trailing_text: str,
    stats: AgendaExtractionStats,
) -> tuple[str, bool]:
    truncated_page_content = page_content
    stop_after_page = False
    lines = page_content.splitlines(keepends=True)
    cursor = 0
    for line_index, raw_line in enumerate(lines):
        candidate_line = raw_line.strip()
        line_length = len(raw_line)
        if not looks_like_end_marker_line(candidate_line):
            cursor += line_length
            continue
        stats.stop_marker_candidates += 1
        lookahead_window = "".join(lines[line_index : line_index + 25]) + "\n" + trailing_text[:2500]
        following_page_text = "".join(lines[line_index + 1 :])
        if _should_truncate_at_marker(candidate_line, lookahead_window, following_page_text):
            truncated_page_content = page_content[:cursor]
            stats.stopped_after_end_marker += 1
            stop_after_page = True
            break
        cursor += line_length
    return truncated_page_content, stop_after_page


def page_has_speaker_context(page_content: str) -> bool:
    page_lower = page_content.lower()
    return (
        "communications" in page_lower
        or "speakers" in page_lower
        or "public comment" in page_lower
        or "item #1" in page_lower
        or "item #2" in page_lower
    )


def _should_truncate_at_marker(current_line: str, lookahead_window: str, following_page_text: str) -> bool:
    if not should_stop_after_marker(current_line, lookahead_window):
        return False
    # Adjournment plus legal-tail markers is terminal; later numbered legal tail must not revive parsing.
    if "adjournment" in normalize_spaces(current_line).lower():
        return True
    return not _has_agenda_item_after_end_marker(following_page_text)


def _has_agenda_item_after_end_marker(following_page_text: str) -> bool:
    for match in _NUMBERED_AGENDA_ITEM_AFTER_END_RE.finditer(following_page_text):
        if _post_marker_title_can_be_agenda_item(match.group(1).strip()):
            return True
    return False


def _post_marker_title_can_be_agenda_item(title: str) -> bool:
    if is_noise_title(title) or is_probable_person_name(title):
        return False
    if _LEGAL_TAIL_TITLE_RE.search(title.lower()):
        return False
    if is_procedural_noise_title(title) or is_contact_or_letterhead_noise(title, ""):
        return False
    return not looks_like_agenda_segmentation_boilerplate(title)


def _page_markers(raw_text: str) -> list[tuple[int, int]]:
    markers: list[tuple[int, int]] = []
    for match in _PAGE_MARKER_RE.finditer(raw_text):
        markers.append((match.start(), int(match.group(1))))
    for match in _INLINE_PAGE_HEADER_RE.finditer(raw_text):
        markers.append((match.start(), int(match.group(1))))
    markers.sort(key=lambda item: item[0])
    return _dedupe_nearby_page_markers(markers)


def _dedupe_nearby_page_markers(markers: list[tuple[int, int]]) -> list[tuple[int, int]]:
    deduped_markers: list[tuple[int, int]] = []
    for position, page_number in markers:
        if deduped_markers and deduped_markers[-1][1] == page_number and (position - deduped_markers[-1][0]) < 120:
            continue
        deduped_markers.append((position, page_number))
    return deduped_markers

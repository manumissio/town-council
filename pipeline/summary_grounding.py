import re
from dataclasses import dataclass

from pipeline.config import SUMMARY_GROUNDING_MIN_COVERAGE
from pipeline.summary_source_quality import tokenize_summary_quality_text


_STOPWORDS = {
    "a",
    "an",
    "and",
    "are",
    "as",
    "at",
    "be",
    "by",
    "for",
    "from",
    "in",
    "is",
    "it",
    "of",
    "on",
    "or",
    "that",
    "the",
    "to",
    "was",
    "were",
    "with",
    "this",
    "these",
    "those",
    "will",
    "would",
    "can",
    "could",
    "may",
    "might",
}
_MIN_CLAIM_CHARS = 5
_CLAIM_PREFIX = re.compile(r"^[^A-Za-z0-9]+")
_SECTION_HEADERS = {
    "why this matters:",
    "top actions:",
    "potential impacts:",
    "unknowns:",
    "major themes:",
    "decision/action requested:",
}


@dataclass(frozen=True)
class GroundingResult:
    is_grounded: bool
    coverage: float
    unsupported_claims: list[str]


def _headline_text(line: str) -> str | None:
    line = _CLAIM_PREFIX.sub("", line)
    if line.lower().startswith("bluf:"):
        return " ".join(line.partition(":")[2].split())
    return None


def extract_claim_lines(summary: str) -> list[str]:
    if not summary:
        return []
    lines = []
    for raw in summary.splitlines():
        line = " ".join(_CLAIM_PREFIX.sub("", raw).split())
        if _is_non_claim_line(line):
            continue
        lines.append(line)
    return lines


def _is_non_claim_line(line: str) -> bool:
    if not line:
        return True
    headline = _headline_text(line)
    if headline is not None:
        return not headline
    lowered = line.lower()
    if lowered in _SECTION_HEADERS:
        return True
    if lowered.endswith(":") and len(tokenize_summary_quality_text(lowered)) <= 6:
        return True
    if lowered.startswith("here") and "summary" in lowered:
        return True
    if "executive summary" in lowered or ("summary" in lowered and lowered.endswith(":")):
        return True
    if lowered.startswith("here's a summary") or lowered.startswith("here is a summary"):
        return True
    if lowered.startswith("summary of the meeting"):
        return True
    return len(line) < _MIN_CLAIM_CHARS


def prune_unsupported_summary_lines(summary: str, source_text: str) -> tuple[str, int]:
    """
    Remove unsupported headlines and bullets while preserving section labels.

    Returns:
      (pruned_summary, removed_count)
    """
    if not (summary or "").strip():
        return "", 0

    source_tokens = set(tokenize_summary_quality_text(source_text or ""))
    if not source_tokens:
        return summary.strip(), 0
    source_prefixes = {tok[:5] for tok in source_tokens if len(tok) >= 5}

    removed = 0
    kept_lines: list[str] = []
    for raw in (summary or "").splitlines():
        line = (raw or "").rstrip()
        stripped = line.strip()
        candidate = re.sub(r"^\s*[\*\-\u2022]+\s*", "", stripped).strip()
        if not candidate or stripped.lower() in _SECTION_HEADERS or _headline_text(candidate) == "":
            kept_lines.append(line)
            continue
        coverage = _claim_coverage(candidate, source_tokens, source_prefixes)
        if coverage < SUMMARY_GROUNDING_MIN_COVERAGE:
            removed += 1
            continue
        kept_lines.append(line)

    return "\n".join(kept_lines).strip(), removed


def _claim_coverage(claim: str, source_tokens: set[str], source_prefixes: set[str]) -> float:
    headline = _headline_text(claim)
    if headline is not None and len(headline) < _MIN_CLAIM_CHARS:
        return 0.0
    claim_tokens = [
        token for token in tokenize_summary_quality_text(headline or claim) if len(token) >= 3 and token not in _STOPWORDS
    ]
    if not claim_tokens:
        # A headline needs source evidence even when it contains only stopwords.
        return 0.0 if headline is not None else 1.0
    matched = 0
    for token in claim_tokens:
        if token in source_tokens:
            matched += 1
            continue
        if len(token) >= 5 and token[:5] in source_prefixes:
            matched += 1
            continue
    return matched / len(claim_tokens)


def is_summary_grounded(summary: str, source_text: str) -> GroundingResult:
    claims = extract_claim_lines(summary)
    if not claims:
        return GroundingResult(is_grounded=False, coverage=0.0, unsupported_claims=["No summary claims found"])

    source_tokens = set(tokenize_summary_quality_text(source_text or ""))
    if not source_tokens:
        unsupported = [_headline_text(claim) or claim for claim in claims[:3]]
        return GroundingResult(is_grounded=False, coverage=0.0, unsupported_claims=unsupported)
    source_prefixes = {tok[:5] for tok in source_tokens if len(tok) >= 5}

    claim_coverages = []
    unsupported = []
    for claim in claims:
        coverage = _claim_coverage(claim, source_tokens, source_prefixes)
        claim_coverages.append(coverage)
        if coverage < SUMMARY_GROUNDING_MIN_COVERAGE:
            unsupported.append(_headline_text(claim) or claim)

    avg_coverage = sum(claim_coverages) / len(claim_coverages)
    return GroundingResult(
        is_grounded=(len(unsupported) == 0),
        coverage=avg_coverage,
        unsupported_claims=unsupported,
    )

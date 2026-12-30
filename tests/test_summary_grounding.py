import pytest

from pipeline.summary_quality import is_summary_grounded, prune_unsupported_summary_lines


TRAFFIC_SOURCE = "The commission discussed traffic safety near local schools."
STADIUM_CLAIM = "Council approved a billion dollar stadium."


def test_summary_grounding_rejects_unsupported_claims():
    source = "Agenda"
    summary = "* CALL TO ORDER\n* ROLL CALL\n* CEREMONIAL MATTERS AND PRESENTATIONS"
    grounded = is_summary_grounded(summary, source)
    assert grounded.is_grounded is False
    assert grounded.unsupported_claims


def test_summary_grounding_accepts_supported_claims():
    source = """
    Call to order.
    Roll call.
    Ceremonial matters and presentations.
    Vote: All Ayes.
    """
    summary = "* Call to order\n* Roll call\n* Ceremonial matters and presentations"
    grounded = is_summary_grounded(summary, source)
    assert grounded.is_grounded is True
    assert grounded.coverage >= 0.45


@pytest.mark.parametrize("headline", [STADIUM_CLAIM, "OK", "Near", "It is on", "Executive summary: Stadium:"])
@pytest.mark.parametrize("body", ["", f"- {TRAFFIC_SOURCE}"])
def test_unsupported_headline_fails_with_or_without_a_supported_bullet(headline: str, body: str) -> None:
    summary = f"BLUF: {headline}\n{body}"

    verdict = is_summary_grounded(summary, TRAFFIC_SOURCE)

    assert not verdict.is_grounded
    assert verdict.unsupported_claims == [headline]
    assert verdict.coverage == (0.5 if body else 0.0)
    assert prune_unsupported_summary_lines(summary, TRAFFIC_SOURCE) == (body, 1)


def test_each_headline_is_checked_without_scoring_the_label() -> None:
    supported = "BLUF: Traffic"
    summary = f"{supported}\n- bluf: {STADIUM_CLAIM}\n- {TRAFFIC_SOURCE}"

    verdict = is_summary_grounded(summary, TRAFFIC_SOURCE)

    assert not verdict.is_grounded
    assert verdict.unsupported_claims == [STADIUM_CLAIM]
    assert verdict.coverage == pytest.approx(2 / 3)
    assert prune_unsupported_summary_lines(summary, TRAFFIC_SOURCE) == (f"{supported}\n- {TRAFFIC_SOURCE}", 1)


@pytest.mark.parametrize(("headline", "supported"), [("Near", False), ("Local roads", True)])
def test_nested_bullet_marks_do_not_change_headline_support(headline: str, supported: bool) -> None:
    summary = f"- * bluf: {headline}"
    assert is_summary_grounded(summary, TRAFFIC_SOURCE).is_grounded is supported
    expected = (summary, 0) if supported else ("", 1)
    assert prune_unsupported_summary_lines(summary, TRAFFIC_SOURCE) == expected


@pytest.mark.parametrize("summary", ["BLUF: Local", TRAFFIC_SOURCE, f"BLUF:\n- {TRAFFIC_SOURCE}"])
def test_supported_claims_do_not_require_both_headline_and_bullets(summary: str) -> None:
    verdict = is_summary_grounded(summary, TRAFFIC_SOURCE)
    assert verdict.is_grounded
    assert verdict.coverage == 1.0
    assert prune_unsupported_summary_lines(summary, TRAFFIC_SOURCE) == (summary, 0)


def test_empty_label_or_missing_source_is_not_evidence() -> None:
    assert not is_summary_grounded("BLUF:", TRAFFIC_SOURCE).is_grounded
    assert not is_summary_grounded("BLUF: Traffic safety", "").is_grounded


def test_ordinary_heading_like_bullet_does_not_become_a_headline() -> None:
    summary = f"- Stadium costs:\n- {TRAFFIC_SOURCE}"
    assert is_summary_grounded(summary, TRAFFIC_SOURCE).is_grounded
    assert prune_unsupported_summary_lines(summary, TRAFFIC_SOURCE) == (f"- {TRAFFIC_SOURCE}", 1)

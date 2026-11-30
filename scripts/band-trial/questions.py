"""Every word J1 sends to Jev, in one place (WP-J1, plan §16.4 item 14).

Freeze this file before a scored run: the run log records its hash, and a
scored run is only comparable with runs that used the same hash. Tune the
wording on B-mask, never on shelf items.

Jev makes the judgments; ``trial.decide`` turns them into the band verdict.
"""

from __future__ import annotations

MODEL = "jev-1.14.0"  # pinned, as 8C pins its client (>= 1.14)

# Price per input token (docs.typesafe.ai/go/models, 2026-11-29: $0.042 per
# million input tokens; output tokens are free).
USD_PER_INPUT_TOKEN = 0.042 / 1_000_000

# Noul thresholds (the TypeSafe guidance's starting point). Between them, the
# question is unsettled and the owner reads the band as usual.
YES = 0.7
NO = 0.3


def same_work(key: str) -> dict:
    """One Noul per candidate work: is the listing an edition of this book?

    Frozen 2026-11-30 from tune.py (v1): on B-mask/B-open it settled 89-90%
    of cases on both splits against v0's 81-82%, with fewer real errors.
    """
    return {
        "type": "noul",
        "instructions": f"Is `listing` an edition of the book in `candidates.{key}`?",
        "criteria": {
            "true": (
                "The listing sells that same work: the same text in any edition, "
                "from any publisher or year, illustrated, annotated or retitled, "
                "or translated between Chinese and English."
            ),
            "false": (
                "The listing sells a different work: another book with a similar "
                "title, a different book by the same author, one story or part "
                "taken from it, a collection it only appears in, or a study guide, "
                "commentary or abridgement of it."
            ),
        },
    }


ANY_MATCH = {
    "type": "noul",
    "instructions": "Is `listing` an edition of one of the books in `candidates`?",
    "criteria": {
        "true": (
            "One of the candidates is the work the listing sells, in any edition, "
            "translation or retitling."
        ),
        "false": (
            "The listing sells a different work from every candidate, even where "
            "a candidate has a similar title or the same author."
        ),
    },
}


def same_work_v3(key: str) -> dict:
    """v3 candidate: v1 with translation from any language, not only ZH<->EN."""
    q = same_work(key)
    q["criteria"] = {**q["criteria"], "true": q["criteria"]["true"].replace(
        "or translated between Chinese and English.", "or translated from another language.")}
    return q


ANY_MATCH_V3 = {**ANY_MATCH, "criteria": {**ANY_MATCH["criteria"], "true": (
    "One of the candidates is the work the listing sells, in any edition, "
    "translation into any language, or retitling.")}}


# The first wording (#121), kept so tune.py can rerun the comparison.
def same_work_v0(key: str) -> dict:
    return {
        "type": "noul",
        "instructions": f"Is `listing` a copy of the book in `candidates.{key}`?",
        "criteria": {
            "true": (
                "The listing sells an edition of that same work: the same text, "
                "possibly from another publisher or year, with another cover, "
                "or translated between Chinese and English."
            ),
            "false": (
                "The listing sells a different book: another work with a similar "
                "title, a different work by the same author, or a companion "
                "volume, study guide or abridgement of that work."
            ),
        },
    }


ANY_MATCH_V0 = {
    "type": "noul",
    "instructions": "Is `listing` a copy of one of the books in `candidates`?",
    "criteria": {
        "true": "One of the candidate books is the work the listing sells.",
        "false": "The listing sells a book that is not among the candidates.",
    },
}

# Wordings tune.py can put side by side in one request over the same state.
VARIANTS = {
    "v0": (same_work_v0, ANY_MATCH_V0),
    "v1": (same_work, ANY_MATCH),  # live
    "v3": (same_work_v3, ANY_MATCH_V3),  # tried 2026-11-30: no measurable gain
}

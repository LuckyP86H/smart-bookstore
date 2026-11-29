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
    """One Noul per candidate work: is the listing this book?"""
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


ANY_MATCH = {
    "type": "noul",
    "instructions": "Is `listing` a copy of one of the books in `candidates`?",
    "criteria": {
        "true": "One of the candidate books is the work the listing sells.",
        "false": "The listing sells a book that is not among the candidates.",
    },
}

"""Unit tests for reembed_books.py's pure functions (PR 5 fix round).

recipe_text / text_hash are the provenance core of the F2 re-embed
job: the stored hash decides which rows a later run re-embeds, so
their exact behaviour is pinned here. The network/DB paths of the
job are owner-gated and not exercised.

Run from this directory: python -m unittest test_reembed_books
(unittest-based, so pytest can also collect it where available).
"""

import hashlib
import unittest
from unittest import mock

import reembed_books


def row(**overrides):
    base = {
        "title": "Effective Java",
        "author": "Joshua Bloch",
        "genre": "FICTION",
        "categories": ["programming", "java"],
        "description": "The definitive guide.",
    }
    base.update(overrides)
    return base


class RecipeTextTests(unittest.TestCase):
    def test_full_row_joins_in_recipe_order(self):
        self.assertEqual(
            reembed_books.recipe_text(row()),
            "Effective Java\nJoshua Bloch\nFICTION\n"
            "programming java\nThe definitive guide.",
        )

    def test_categories_join_with_single_spaces(self):
        self.assertEqual(
            reembed_books.recipe_text(row(categories=["a", "b", "c"])),
            "Effective Java\nJoshua Bloch\nFICTION\na b c\n"
            "The definitive guide.",
        )

    def test_empty_and_none_parts_are_skipped(self):
        self.assertEqual(
            reembed_books.recipe_text(
                row(genre=None, categories=[], description="")
            ),
            "Effective Java\nJoshua Bloch",
        )

    def test_none_categories_behave_like_empty(self):
        self.assertEqual(
            reembed_books.recipe_text(row(categories=None)),
            "Effective Java\nJoshua Bloch\nFICTION\nThe definitive guide.",
        )

    def test_all_empty_row_gives_empty_text(self):
        self.assertEqual(
            reembed_books.recipe_text(
                row(title=None, author=None, genre=None,
                    categories=None, description=None)
            ),
            "",
        )


class TextHashTests(unittest.TestCase):
    def test_matches_sha256_hexdigest(self):
        text = "Effective Java\nJoshua Bloch"
        self.assertEqual(
            reembed_books.text_hash(text),
            hashlib.sha256(text.encode("utf-8")).hexdigest(),
        )

    def test_known_vectors(self):
        self.assertEqual(
            reembed_books.text_hash(""),
            "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
        )
        self.assertEqual(
            reembed_books.text_hash("abc"),
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
        )

    def test_unicode_is_utf8_encoded(self):
        text = "红楼梦"
        self.assertEqual(
            reembed_books.text_hash(text),
            hashlib.sha256(text.encode("utf-8")).hexdigest(),
        )

    def test_distinct_texts_hash_distinctly(self):
        self.assertNotEqual(
            reembed_books.text_hash("a"), reembed_books.text_hash("b")
        )


class EmbedBatchUsageTests(unittest.TestCase):
    """The job totals tokens from the shared client's normalised usage:
    Workers AI reports them as cost_metric_value_1 (H1 review note)."""

    def test_input_tokens_come_from_cost_metric(self):
        body = {"result": {"data": [[0.0] * 1024],
                           "meta": {"cost_metric_name_1": "input_tokens",
                                    "cost_metric_value_1": 17,
                                    "neurons": 0.5}}}
        with mock.patch.object(reembed_books.embed_works, "cf_call",
                               return_value=(200, body)):
            _vectors, usage = reembed_books.embed_batch("acct", ["one text"])
        self.assertEqual(usage["input_tokens"], 17)
        self.assertEqual(usage["neurons"], 0.5)

    def test_missing_cost_metric_is_unmeasured_not_zero(self):
        # main() records NULL for an unmeasured total; that relies on
        # the shared client surfacing None here, never a fabricated 0.
        body = {"result": {"data": [[0.0] * 1024],
                           "meta": {"neurons": 0.5}}}
        with mock.patch.object(reembed_books.embed_works, "cf_call",
                               return_value=(200, body)):
            _vectors, usage = reembed_books.embed_batch("acct", ["one text"])
        self.assertIsNone(usage["input_tokens"])
        self.assertEqual(usage["neurons"], 0.5)


if __name__ == "__main__":
    unittest.main()

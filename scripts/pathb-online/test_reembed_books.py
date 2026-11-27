"""Unit tests for reembed_books.py's pure functions (PR 5 fix round).

recipe_text / text_hash are the provenance core of the F2 re-embed
job: the stored hash decides which rows a later run re-embeds, so
their exact behaviour is pinned here. The real network/DB paths of
the job are owner-gated and not exercised: the WP-H2 cases below run
main() against an in-memory fake connection with the Workers AI
transport mocked, so no request is ever opened.

Run from this directory: python -m unittest test_reembed_books
(unittest-based, so pytest can also collect it where available).
It needs no dynamic_credentials (WP-H2: the import moved into the
call path).
"""

import hashlib
import io
import os
import subprocess
import sys
import unittest
import urllib.request
from contextlib import redirect_stdout
from pathlib import Path
from unittest import mock

import reembed_books

HERE = Path(__file__).resolve().parent
embed_works = reembed_books.embed_works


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


# -- WP-H2: network-free dry run, probe ordering, off-VM token path -------

class _Result:
    def __init__(self, rows):
        self._rows = rows

    def fetchall(self):
        return list(self._rows)

    def fetchone(self):
        return self._rows[0]


class FakeConn:
    """In-memory stand-in for the psycopg connection main() opens.
    Records every statement in a shared ``events`` list."""

    def __init__(self, events, rows):
        self.events = events
        self.rows = rows
        self.statements = []

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        return False

    def execute(self, sql, params=None):
        verb = sql.split()[0].upper()
        self.statements.append(verb)
        self.events.append(f"sql:{verb}")
        if verb == "SELECT":
            return _Result(self.rows)
        if verb == "INSERT":
            return _Result([{"id": 41}])
        return _Result([])

    def commit(self):
        self.events.append("commit")


def book(book_id, **overrides):
    base = dict(row(), id=book_id, embedding_text_hash=None,
                embedding_model=None)
    base.update(overrides)
    return base


def cf_response(dim, n=1):
    return (200, {"result": {"data": [[0.0] * dim] * n,
                             "meta": {"cost_metric_name_1": "input_tokens",
                                      "cost_metric_value_1": 3,
                                      "neurons": 0.1}}})


class MainHarness(unittest.TestCase):
    def run_main(self, argv, env, rows=(), probe_dim=1024):
        events = []
        conns = []

        def fake_connect(url):
            events.append("connect")
            conn = FakeConn(events, list(rows))
            conns.append(conn)
            return conn

        def fake_cf_call(path, payload, timeout=120.0):
            events.append("cf_call")
            return cf_response(probe_dim if payload["text"] ==
                               [reembed_books.PROBE_TEXT] else 1024,
                               len(payload["text"]))

        out = io.StringIO()
        with mock.patch.dict(os.environ, env, clear=True), \
                mock.patch.object(reembed_books, "connect", fake_connect), \
                mock.patch.object(embed_works, "cf_call",
                                  side_effect=fake_cf_call) as cf, \
                redirect_stdout(out):
            code = reembed_books.main(argv)
        return code, events, cf, conns, out.getvalue()


class NetworkFreeDryRunTests(MainHarness):
    def test_dry_run_makes_no_workers_ai_call(self):
        code, events, cf, conns, out = self.run_main(
            [], {"DATABASE_URL": "postgresql://fake"},
            rows=[book(1), book(2)])
        self.assertEqual(code, 0)
        cf.assert_not_called()
        self.assertNotIn("cf_call", events)
        self.assertIn("rows needing (re-)embedding: 2", out)
        self.assertIn("F7 probe: not run", out)

    def test_dry_run_only_reads(self):
        code, events, _cf, conns, _out = self.run_main(
            [], {"DATABASE_URL": "postgresql://fake"}, rows=[book(1)])
        self.assertEqual(code, 0)
        self.assertEqual(conns[0].statements, ["SELECT"])
        self.assertNotIn("commit", events)

    def test_dry_run_needs_no_account_id_or_credential(self):
        # No CLOUDFLARE_ACCOUNT_ID, no CLOUDFLARE_API_TOKEN, no
        # surrogate helper: the dry run still completes.
        with mock.patch.object(embed_works, "_load_surrogate",
                               return_value=None):
            code, _events, cf, _conns, _out = self.run_main(
                ["--limit", "1"], {"DATABASE_URL": "postgresql://fake"},
                rows=[book(1), book(2)])
        self.assertEqual(code, 0)
        cf.assert_not_called()


class ApplyProbeOrderTests(MainHarness):
    ENV = {"DATABASE_URL": "postgresql://fake",
           "CLOUDFLARE_ACCOUNT_ID": "acct"}

    def test_probe_runs_before_the_database_is_opened(self):
        code, events, _cf, conns, _out = self.run_main(
            ["--apply"], self.ENV, rows=[book(1), book(2)])
        self.assertEqual(code, 0)
        self.assertEqual(events[0], "cf_call")       # the F7 probe
        self.assertEqual(events[1], "connect")
        first_write = min(i for i, e in enumerate(events)
                          if e in ("sql:INSERT", "sql:UPDATE"))
        self.assertLess(events.index("cf_call"), first_write)
        self.assertEqual(conns[0].statements,
                         ["SELECT", "INSERT", "UPDATE", "UPDATE", "UPDATE"])

    def test_failed_probe_aborts_before_any_connection(self):
        code, events, cf, conns, out = self.run_main(
            ["--apply"], self.ENV, rows=[book(1)], probe_dim=384)
        self.assertEqual(code, 1)
        self.assertEqual(events, ["cf_call"])
        self.assertEqual(conns, [])
        self.assertIn("F7 ABORT", out)

    def test_apply_without_account_id_stops_before_anything(self):
        code, events, cf, conns, _out = self.run_main(
            ["--apply"], {"DATABASE_URL": "postgresql://fake"},
            rows=[book(1)])
        self.assertEqual(code, 2)
        self.assertEqual(events, [])


class OffVmTokenPathTests(unittest.TestCase):
    """The shared client's credential choice (embed_works._authorise)."""

    def request(self, url=None):
        return urllib.request.Request(
            url or f"{embed_works.API_BASE}/accounts/acct/ai/run/x")

    def test_module_imports_without_dynamic_credentials(self):
        code = ("import sys; sys.path.insert(0, %r); import reembed_books; "
                "print(sorted(m for m in ('dynamic_credentials', "
                "'urllib.request', 'http.client') if m in sys.modules))"
                % str(HERE))
        env = {k: v for k, v in os.environ.items() if k != "PYTHONPATH"}
        out = subprocess.run([sys.executable, "-c", code], env=env,
                             capture_output=True, text=True, check=True)
        self.assertEqual(out.stdout.strip(), "[]")

    def test_token_env_used_when_surrogate_absent(self):
        req = self.request()
        with mock.patch.object(embed_works, "_load_surrogate",
                               return_value=None), \
                mock.patch.dict(os.environ,
                                {"CLOUDFLARE_API_TOKEN": "test-token"}):
            self.assertEqual(embed_works._authorise(req), "token_env")
        self.assertEqual(req.get_header("Authorization"),
                         "Bearer test-token")

    def test_surrogate_wins_on_the_vm(self):
        calls = []
        req = self.request()
        with mock.patch.object(
                embed_works, "_load_surrogate",
                return_value=lambda r, conn, allowed_hosts: calls.append(
                    (conn, allowed_hosts))), \
                mock.patch.dict(os.environ,
                                {"CLOUDFLARE_API_TOKEN": "test-token"}):
            self.assertEqual(embed_works._authorise(req), "surrogate")
        self.assertEqual(calls, [("custom.cloudflare",
                                  ["api.cloudflare.com"])])
        self.assertIsNone(req.get_header("Authorization"))

    def test_token_never_sent_to_another_host(self):
        req = self.request("https://example.invalid/client/v4/x")
        with mock.patch.object(embed_works, "_load_surrogate",
                               return_value=None), \
                mock.patch.dict(os.environ,
                                {"CLOUDFLARE_API_TOKEN": "test-token"}):
            with self.assertRaisesRegex(RuntimeError, "refusing"):
                embed_works._authorise(req)
        self.assertIsNone(req.get_header("Authorization"))

    def test_malformed_token_refused_without_echoing_it(self):
        for bad in ("abc\ndef", "a b"):
            req = self.request()
            with mock.patch.object(embed_works, "_load_surrogate",
                                   return_value=None), \
                    mock.patch.dict(os.environ,
                                    {"CLOUDFLARE_API_TOKEN": bad}):
                with self.assertRaisesRegex(RuntimeError, "malformed") as cm:
                    embed_works._authorise(req)
            self.assertNotIn(bad, str(cm.exception))
            self.assertIsNone(req.get_header("Authorization"))

    def test_no_credential_raises_before_any_request(self):
        env = {k: v for k, v in os.environ.items()
               if k != "CLOUDFLARE_API_TOKEN"}
        with mock.patch.object(embed_works, "_load_surrogate",
                               return_value=None), \
                mock.patch.dict(os.environ, env, clear=True), \
                mock.patch("urllib.request.build_opener") as opener:
            with self.assertRaisesRegex(RuntimeError,
                                        "no Cloudflare credentials"):
                embed_works.cf_call("/accounts/acct/tokens/verify", None)
        opener.assert_not_called()


if __name__ == "__main__":
    unittest.main()

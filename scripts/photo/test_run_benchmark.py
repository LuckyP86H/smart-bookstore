"""Runner tests: fake models, generated pages, no network (WP-8D)."""

from __future__ import annotations

import csv
import json
import os
import re
import sys
from pathlib import Path

import pytest

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))

import report  # noqa: E402
import run_benchmark as rb  # noqa: E402

pytestmark = pytest.mark.skipif(not (rb.REPO / "node_modules/.bin/esbuild").exists(), reason="needs npm ci")


@pytest.fixture()
def shelf(tmp_path):
    assert rb.main(["rehearse", str(tmp_path / "shelf"), "--books", "8"]) == 0
    return tmp_path / "shelf" / "capture.csv"


def reply(api, model, body):
    """Yes to everything, and the first option: a valid answer to any question."""
    usage = {"input_tokens": 1000, "output_tokens": 0}
    if "fields" in body:
        return 200, {"answers": {k: {"value": None} for k in body["fields"]}, "usage": usage}
    if "prompt" in body:
        picks = dict(re.findall(r"^- (\w+): .*option keys:\n    (\w+):", body["prompt"], re.M))
        yes = dict.fromkeys(re.findall(r"^- (\w+): (?:(?!option keys:$|^- )[\s\S])*?Answer \"yes\"", body["prompt"], re.M), "yes")
        return 200, {"response": json.dumps({**yes, **picks}),
                     "usage": {"prompt_tokens": 1000, "completion_tokens": 50}}
    answers = {k: {"noul": 0.9} if q["type"] == "noul" else {"choice": next(iter(q["criteria"]))}
               for k, q in body["questions"].items()}
    return 200, {"model": "jev-1.16.0", "answers": answers, "usage": usage}


def go(shelf, *args, call=reply):
    return rb.main(["run", str(shelf), *args], call=call)


def runs(shelf):
    return rb.read_jsonl(shelf.parent / "b-photo-run" / "runs.jsonl")


def test_whole_run_report_and_replay(shelf, monkeypatch, capsys):
    monkeypatch.setattr(report, "RESULTS", shelf.parent / "never.md")
    assert go(shelf) == 0
    first = runs(shelf)
    assert {r["system"] for r in first} == set(rb.SYSTEMS)
    assert all(r["attempt"] == 1 and r["ok"] for r in first), [r["error"] for r in first if not r["ok"]][:3]
    # Every system faces the same flow (b) cases.
    b = {s: {r["case_id"] for r in first if r["flow"] == "b" and r["system"] == s} for s in rb.OFFICIAL}
    assert b["jev"] and b["jev"] == b["workers_ai_vision"]
    assert rb.main(["verify", str(shelf)]) == 0
    assert rb.main(["report", str(shelf)]) == 0
    text = (shelf.parent / "b-photo-run" / "RESULTS.md").read_text(encoding="utf-8")
    assert "REHEARSAL" in text and "No photo" in text and "`date_proof`: 8 photos" in text
    assert not (shelf.parent / "never.md").exists()
    # A second run asks nothing.
    assert go(shelf, call=lambda *_: pytest.fail("asked again")) == 0


def test_no_truth_reaches_a_model(shelf):
    seen = []
    go(shelf, "--systems", "jev,clairic", call=lambda api, m, body: (seen.append((api, body)), reply(api, m, body))[1])
    with shelf.open(encoding="utf-8") as f:
        rows = list(csv.DictReader(f))
    assert seen
    for _api, body in seen:
        state = json.dumps(body.get("state", {}), ensure_ascii=False)
        for r in rows:
            for col in ("isbn13_printed", "true_edition_key", "true_work_key", "publishers", "printing_line"):
                assert r[col] == "" or r[col] not in state
    assert set(rb.Capture(shelf).typed("SYN-001")) == {"case_id", "title", "author"}


def test_a_failed_first_attempt_stays_failed(shelf):
    def down(api, model, body):
        raise TimeoutError("timed out")
    assert go(shelf, "--systems", "jev", "--flows", "a", call=down) == 0
    assert all(not r["ok"] and r["attempt"] == 1 for r in runs(shelf))
    assert go(shelf, "--systems", "jev", "--flows", "a", call=lambda *_: pytest.fail("retried unasked")) == 0
    assert go(shelf, "--systems", "jev", "--flows", "a", "--retry-failed") == 0
    again = [r for r in runs(shelf) if r["ok"]]
    assert again and {r["attempt"] for r in again} == {2}
    rows = rb.answers(shelf.parent / "b-photo-run")
    assert not [r for r in rows if r["system"] == "jev" and r["field"] == "edition_key" and r["attempt"] == 1]


def test_an_interrupted_question_is_the_first_attempt(shelf):
    out = shelf.parent / "b-photo-run"
    (out / "calls.jsonl").write_text(json.dumps(
        {"ev": "sent", "key": "jev/a/SYN-001/1", "n": 1, "at": rb.now(), "api": "jev"}) + "\n{\"ev\": \"rep")
    go(shelf, "--systems", "jev", "--flows", "a")
    row = next(r for r in runs(shelf) if r["case_id"] == "SYN-001")
    assert not row["ok"] and "interrupted" in row["error"]


@pytest.mark.parametrize("status,text", [(402, "no credit"), (403, "Model Agreement"), (401, "bad key")])
def test_a_refused_account_stops_the_run_and_uses_no_attempt(shelf, status, text, capsys):
    assert go(shelf, "--systems", "jev", "--flows", "a", "--workers", "1",
              call=lambda *_: (status, {"error_body": text})) == 2
    assert runs(shelf) == []
    assert text in capsys.readouterr().err
    assert go(shelf, "--systems", "jev", "--flows", "a") == 0
    assert len(runs(shelf)) == 8 and all(r["ok"] for r in runs(shelf))


def test_spending_limits(shelf, capsys):
    assert go(shelf, "--systems", "jev", "--max-usd", "0.001") == 2
    assert "--max-usd" in capsys.readouterr().err
    spent = sum(c.get("usd", 0) for c in rb.read_jsonl(shelf.parent / "b-photo-run" / "calls.jsonl"))
    assert 0 < spent <= 0.001
    assert go(shelf, "--systems", "clef", "--max-neurons", "200") == 2


def test_nothing_may_change_mid_run(shelf, capsys):
    assert go(shelf, "--systems", "jev", "--flows", "a") == 0
    photo = next((shelf.parent / "photos").iterdir())
    original = photo.read_bytes()
    from PIL import Image
    Image.new("RGB", (900, 1200), "white").save(photo, "JPEG")
    assert go(shelf, "--systems", "jev") == 2
    assert "photos" in capsys.readouterr().err
    photo.write_bytes(original)
    assert go(shelf, "--systems", "jev") == 0


def test_a_real_shelf_needs_the_owners_approval(shelf, capsys):
    (shelf.parent / "REHEARSAL").unlink()
    assert go(shelf, call=lambda *_: pytest.fail("asked")) == 2
    assert "approve" in capsys.readouterr().err


def test_no_verdict_before_the_official_pair_is_done(shelf):
    go(shelf, "--systems", "jev")
    rb.main(["report", str(shelf)])
    text = (shelf.parent / "b-photo-run" / "RESULTS.md").read_text(encoding="utf-8")
    assert text.count("No verdict yet") == 3 and "Keep Jev" not in text


def test_check_lists_what_is_missing(shelf, tmp_path, capsys):
    photos = sorted((shelf.parent / "photos").iterdir())
    photos[1].write_bytes(photos[0].read_bytes())
    photos[2].write_bytes(b"not a photo")
    photos[3].unlink()
    hashes = tmp_path / "h.json"
    assert rb.main(["check", str(shelf), "--hashes", str(hashes)]) == 1
    said = capsys.readouterr().out
    assert "142 to go" in said and "the same photo as SYN-001" in said and "no file SYN-004.jpg" in said
    assert "SYN-003" in said
    rb.main(["check", str(shelf), "--hashes", str(hashes), "--write-hashes"])
    photos[0].write_bytes(photos[4].read_bytes())
    assert rb.main(["check", str(shelf), "--hashes", str(hashes)]) == 2
    assert "changed since" in capsys.readouterr().err


def test_ceiling_counts_what_no_model_could_get(shelf):
    cap = rb.Capture(shelf)
    lists = json.loads((shelf.parent / "b-photo-run" / "shortlists.json").read_text(encoding="utf-8"))
    best = rb.ceiling(cap, lists)["a"]["all"]
    # SYN-006's own edition is left off its shortlist on purpose.
    assert best["in_catalogue_only"] == 1 and best["on_shortlist"] == 7 and best["best_possible"] == 0.875


def test_photo_preparation_matches_the_browser(tmp_path):
    ts = (rb.REPO / "frontend/src/components/photo/pipeline.ts").read_text(encoding="utf-8")
    numbers = re.sub(r"_", "", ts)
    assert re.search(r"\b1200\b", numbers) and all(q in ts for q in ("0.85", "0.72", "0.6"))
    from PIL import Image
    im = Image.new("RGB", (4000, 3000), "white")
    exif = im.getexif()
    exif[0x0112] = 6
    im.save(tmp_path / "p.jpg", exif=exif)
    import io
    done = Image.open(io.BytesIO(rb.prepare(tmp_path / "p.jpg")))
    assert done.size == (900, 1200) and not done.getexif()


@pytest.mark.skipif(not os.environ.get("BPHOTO_TEST_DATABASE_URL"), reason="needs a scratch Postgres with the schema")
def test_shortlist_reads_the_catalogue_without_writing(shelf, monkeypatch, capsys):
    import psycopg
    url = os.environ["BPHOTO_TEST_DATABASE_URL"]
    assert "127.0.0.1" in url or "localhost" in url
    out = shelf.parent / "b-photo-run"
    made = json.loads((out / "shortlists.json").read_text(encoding="utf-8"))
    (out / "shortlists.json").unlink()
    with psycopg.connect(url) as db:
        def count():
            return db.execute("SELECT (SELECT count(*) FROM ai_runs), (SELECT count(*) FROM evidence)").fetchone()

        snap = db.execute("SELECT snapshot_id FROM ref_works LIMIT 1").fetchone()[0]
        works = {}
        for e in {c["editionId"]: c for v in made["cases"].values() for c in v["candidates"]}.values():
            if e["workId"] not in works:
                works[e["workId"]] = db.execute(
                    "INSERT INTO ref_works (source, source_key, snapshot_id, title, title_key) "
                    "VALUES ('openlibrary', %s, %s, %s, lower(%s)) RETURNING id",
                    (e["work_key"], snap, e["workTitle"], e["workTitle"])).fetchone()[0]
            db.execute("INSERT INTO ref_editions (source, source_key, snapshot_id, work_ref_id, title, title_key, "
                       "isbn13, publisher, publish_year) VALUES ('openlibrary', %s, %s, %s, %s, lower(%s), %s, %s, %s)",
                       (e["edition_key"], snap, works[e["workId"]], e["editionTitle"], e["editionTitle"],
                        e["isbn13"], e["publisher"], e["publishYear"]))
        db.commit()
        try:
            before = count()
            monkeypatch.setenv("DATABASE_URL", url)
            assert rb.main(["shortlist", str(shelf)]) == 0, capsys.readouterr().err
            db.commit()
            assert count() == before
        finally:
            db.execute("DELETE FROM ref_editions WHERE source_key LIKE '/books/SYN%'")
            db.execute("DELETE FROM ref_works WHERE source_key LIKE '/works/SYN%'")
            db.commit()
    got = json.loads((out / "shortlists.json").read_text(encoding="utf-8"))["cases"]["SYN-001"]
    assert got["first_question"] and got["db_queries"] > 3
    assert {"/books/SYN1M"} <= {c["edition_key"] for c in got["candidates"]}


def test_a_refused_call_resent_and_lost_is_not_asked_again(shelf):
    out = shelf.parent / "b-photo-run"
    rows = [
        {"ev": "sent", "key": "jev/a/SYN-001/1", "n": 1, "at": rb.now(), "api": "jev"},
        {"ev": "refused", "key": "jev/a/SYN-001/1", "n": 1, "at": rb.now(), "api": "jev"},
        {"ev": "sent", "key": "jev/a/SYN-001/1", "n": 1, "at": rb.now(), "api": "jev"},
    ]
    (out / "calls.jsonl").write_text("".join(json.dumps(r) + "\n" for r in rows), encoding="utf-8")
    assert go(shelf, "--systems", "jev", "--flows", "a") == 0
    row = next(r for r in runs(shelf) if r["case_id"] == "SYN-001")
    assert not row["ok"] and "interrupted" in row["error"]


def test_duplicate_systems_and_bad_caps_are_refused(shelf, capsys):
    assert go(shelf, "--systems", "jev,jev") == 2
    assert go(shelf, "--flows", "aa") == 2
    assert go(shelf, "--max-usd", "nan") == 2
    assert go(shelf, "--workers", "0") == 2
    assert runs(shelf) == []


def test_report_refuses_a_capture_changed_after_the_run(shelf):
    go(shelf, "--systems", "jev", "--flows", "a")
    text = shelf.read_text(encoding="utf-8")
    shelf.write_text(text.replace("Ada Merrow", "Ada Other", 1), encoding="utf-8")
    assert rb.main(["report", str(shelf)]) == 2

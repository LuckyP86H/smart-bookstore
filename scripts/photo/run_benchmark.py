"""B-photo benchmark runner (WP-8D; plan §7.1-§7.4, §16.3).

Rules: research/b-photo/PREREGISTRATION.md. How a run works, and why:
research/b-photo/PROTOCOL.md. Scoring stays in score.py.

    run_benchmark.py check      CAPTURE.csv     what is still missing (free, no keys)
    run_benchmark.py shortlist  CAPTURE.csv     freeze the candidates; best possible score
    run_benchmark.py run        CAPTURE.csv     ask the models; stop and resume at will
    run_benchmark.py verify     CAPTURE.csv     rebuild every answer from the record
    run_benchmark.py report     CAPTURE.csv     score it and write RESULTS.md
    run_benchmark.py rehearse   FOLDER          make a fake shelf to try the above on

Keys come from the environment and are never stored or printed:
DATABASE_URL (shortlist only, used read-only), TYPESAFE_API_KEY, and
CLOUDFLARE_API_TOKEN through embed_works.cf_call.
"""

from __future__ import annotations

import argparse
import csv
import hashlib
import io
import json
import os
import queue
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.request
from collections import Counter, defaultdict
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
from pathlib import Path

HERE = Path(__file__).resolve().parent
REPO = HERE.parents[1]
sys.path[:0] = [str(HERE), str(REPO / "scripts" / "catalogue")]

import score as scorer  # noqa: E402  (also puts scripts/enzh on the path)
import synthetic  # noqa: E402
from capture_to_cases import split_list  # noqa: E402

HASHES = REPO / "research" / "b-photo" / "PHOTO_HASHES.json"
# The browser pipeline's numbers (frontend/src/components/photo/pipeline.ts;
# held equal by test_run_benchmark.py).
MAX_EDGE, QUALITY, MAX_BYTES = 1200, (85, 72, 60), 4 * 1024 * 1024
# TypeSafe refuses a side under 280 px.
MIN_SIDE = 280

JEV_URL = "https://api.typesafe.ai/v1/systemone"
NEURON_USD = 0.011 / 1000
# In the order they are asked: the pair that decides, then the extras, dearest
# last. USD per million tokens, input and output (vendor pages, 2027-01-02).
SYSTEMS = {
    "jev": {"api": "jev", "model": "jev-1.16.0", "flows": "abc", "usd": (0.042, 0.0)},
    "workers_ai_vision": {"api": "workers_ai", "model": "@cf/meta/llama-3.2-11b-vision-instruct",
                          "flows": "abc", "usd": (0.0485, 0.676)},
    "clef_flash": {"api": "workers_ai", "model": "@cf/cloudflare/clef-flash", "flows": "abc",
                   "usd": (0.038, 0.0)},
    "clairic": {"api": "workers_ai", "model": "@cf/cloudflare/clairic", "flows": "a", "usd": (0.1, 0.0)},
    "clef": {"api": "workers_ai", "model": "@cf/cloudflare/clef-2", "flows": "abc", "usd": (0.24, 0.0)},
}
OFFICIAL = ("jev", "workers_ai_vision")
BASELINE = "no_photo"  # the shortlist's first edition, without looking at the page
# Tokens one call is assumed to use until its real count is known.
CALL_TOKENS = (8000, 600)
# Outbound requests a photo flow makes besides its model calls: reading the
# stored photo, and the one Hyperdrive connection (queries are logged apart).
OTHER_SUBREQUESTS = 2
TIMEOUT_S = 90


class Stop(Exception):
    """The run must pause: no credit, no access, or a spending limit."""


def sha(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def read_jsonl(path: Path) -> list:
    if not path.exists():
        return []
    out = []
    for line in path.read_text(encoding="utf-8").splitlines():
        try:
            out.append(json.loads(line))
        except json.JSONDecodeError:
            # A line cut short by a crash. What it recorded counts as lost.
            continue
    return out


def write_json(path: Path, value) -> None:
    path.write_text(json.dumps(value, ensure_ascii=False, indent=1, sort_keys=True) + "\n", encoding="utf-8")


# --- the capture file and its photos ------------------------------------

class Capture:
    def __init__(self, path: Path, not_before: str = scorer.NOT_BEFORE):
        self.path = path
        self.cases, self.proof, self.examples = scorer.load_truth(path, not_before=not_before)
        with path.open(encoding="utf-8-sig", newline="") as f:
            self.rows = {r["case_id"].strip(): r for r in csv.DictReader(f)}
        self.photographed = [c for c in self.cases.values() if c.photographed]

    def photo(self, case_id: str) -> Path:
        return self.path.parent / self.rows[case_id]["photo_file"].strip()

    def typed(self, case_id: str) -> dict:
        """All a merchant would have typed. No other column leaves this file:
        the publisher, year, ISBN and keys are what the models must find."""
        row = self.rows[case_id]
        return {"case_id": case_id, "title": row["title"].strip(),
                "author": ", ".join(split_list(row["authors"]))}


def prepare(source: Path) -> bytes:
    """The photo as the site would upload it: turned upright by its own
    orientation tag, longest side 1,200 px, JPEG, no metadata."""
    from PIL import Image, ImageOps

    if source.suffix.lower() == ".heic":
        try:
            import pillow_heif
        except ImportError:
            raise ValueError("HEIC needs `pip install pillow-heif`, or convert it to JPEG") from None
        pillow_heif.register_heif_opener()
    with Image.open(source) as im:
        im = ImageOps.exif_transpose(im).convert("RGB")
        scale = MAX_EDGE / max(im.size)
        if scale < 1:
            im = im.resize([max(1, round(s * scale)) for s in im.size], Image.Resampling.LANCZOS)
        for quality in QUALITY:
            out = io.BytesIO()
            im.save(out, "JPEG", quality=quality)
            if out.tell() <= MAX_BYTES:
                return out.getvalue()
    raise ValueError("still over 4 MB after resizing")


def readiness(cap: Capture) -> dict:
    """What the shelf pass still needs, and photos that would be wasted."""
    params = scorer.DecisionParams()
    have = Counter(s for c in cap.photographed for s in c.strata)
    need = {**params.min_stratum_n, "all": params.min_total_n["a"]}
    problems, hashes = {}, {}
    for c in cap.photographed:
        path = cap.photo(c.case_id)
        try:
            raw = path.read_bytes()
            hashes[c.case_id] = sha(raw)
            from PIL import Image
            with Image.open(io.BytesIO(prepare(path))) as im:
                if min(im.size) < MIN_SIDE:
                    problems[c.case_id] = f"only {min(im.size)} px on its short side"
        except FileNotFoundError:
            problems[c.case_id] = f"no file {path.name}"
        except Exception as err:  # noqa: BLE001  any unreadable photo is the owner's to retake
            problems[c.case_id] = str(err)
    seen: dict = {}
    for cid, h in hashes.items():
        if h in seen:
            problems[cid] = f"the same photo as {seen[h]}"
        seen.setdefault(h, cid)
    return {
        "strata": {s: {"have": have[s], "need": n, "missing": max(0, n - have[s])} for s, n in need.items()},
        "books": len({c.base_case_id for c in cap.photographed}),
        "problems": problems, "hashes": hashes,
        "capture_errors": {c.case_id: c.capture_errors for c in cap.cases.values() if c.capture_errors},
        "excluded_by_date": cap.proof["excluded"],
    }


def check_hashes(cap: Capture, hashes: dict, path: Path) -> str:
    """Compares photos with the hashes committed when they were taken."""
    if not path.exists():
        return "none committed"
    committed = json.loads(path.read_text(encoding="utf-8"))
    changed = sorted(c for c, h in hashes.items() if committed.get(c) not in (None, h))
    if changed:
        raise Stop(f"photos changed since their hashes were committed: {', '.join(changed)}")
    return f"{sum(c in committed for c in hashes)} of {len(hashes)} photos match their committed hash"


# --- the Worker code, in a Node process ----------------------------------

def build_driver(out: Path) -> Path:
    bundle = out / "driver.mjs"
    subprocess.run([str(REPO / "node_modules/.bin/esbuild"), str(HERE / "driver.ts"), "--bundle",
                    "--platform=node", "--format=esm", "--log-level=warning", f"--outfile={bundle}",
                    "--banner:js=import{createRequire}from'module';const require=createRequire(import.meta.url);"],
                   check=True, cwd=REPO)
    return bundle


class Driver:
    def __init__(self, bundle: Path):
        # Node gets the database address for "shortlist" and no other secret.
        env = {k: v for k, v in os.environ.items() if k not in ("TYPESAFE_API_KEY", "CLOUDFLARE_API_TOKEN")}
        self.p = subprocess.Popen(["node", str(bundle)], stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                  text=True, encoding="utf-8", env=env)

    def _send(self, value) -> None:
        self.p.stdin.write(json.dumps(value, ensure_ascii=False) + "\n")
        self.p.stdin.flush()

    def ask(self, op: dict, on_call=None, on_item=None) -> dict:
        self._send(op)
        for line in self.p.stdout:
            msg = json.loads(line)
            if "call" in msg:
                self._send(on_call(msg["call"]))
            elif "result" in msg or "failed" in msg:
                return msg
            elif on_item:
                on_item(msg)
        raise RuntimeError(f"driver exited ({self.p.wait()})")

    def close(self) -> None:
        self.p.kill()
        self.p.wait()


# --- calling the models ----------------------------------------------------

def post_jev(body: dict) -> tuple:
    key = os.environ.get("TYPESAFE_API_KEY", "").strip()
    if not key:
        raise RuntimeError("TYPESAFE_API_KEY is not set")
    headers = {"Authorization": f"Bearer {key}",
               "Content-Type": "application/json", "User-Agent": "b-photo-benchmark"}
    if body.get("assets"):
        headers["TypeSafe-Danger-Zone-Images"] = "true"
    req = urllib.request.Request(JEV_URL, json.dumps(body).encode(), headers)
    try:
        with urllib.request.urlopen(req, timeout=TIMEOUT_S) as r:
            return r.status, json.loads(r.read())
    except urllib.error.HTTPError as err:
        return err.code, {"error_body": err.read().decode("utf-8", "replace")[:1000]}


def post_workers_ai(model: str, body: dict) -> tuple:
    import embed_works
    status, reply = embed_works.cf_call(f"/accounts/{embed_works.ACCOUNT_ID}/ai/run/{model}", body, timeout=TIMEOUT_S)
    return status, reply.get("result", reply) if status == 200 else reply


def live_call(api: str, model: str, body: dict) -> tuple:
    return post_jev(body) if api == "jev" else post_workers_ai(model, body)


def refused(api: str, status: int, text: str) -> bool:
    """True when the account was turned away, so no model saw the page."""
    if status in (401, 402, 403):
        return True
    return api == "workers_ai" and status == 429 and ("neuron" in text.lower() or "4006" in text)


def usage_of(reply) -> tuple:
    u = (reply or {}).get("usage") or {} if isinstance(reply, dict) else {}
    return (u.get("input_tokens", u.get("prompt_tokens")), u.get("output_tokens", u.get("completion_tokens")))


def cost(system: str, tokens: tuple) -> float:
    rate = SYSTEMS[system]["usd"]
    known = [t if isinstance(t, (int, float)) else CALL_TOKENS[i] for i, t in enumerate(tokens)]
    return sum(t * r for t, r in zip(known, rate)) / 1e6


class Recorder:
    """Writes every call before it is sent and every reply as it arrives, so
    a run can stop anywhere, and enforces the spending limits."""

    def __init__(self, out: Path, call=live_call, max_usd: float = 1.0, max_neurons: int = 6000):
        self.out, self.call, self.max_usd, self.max_neurons = out, call, max_usd, max_neurons
        self.lock = threading.Lock()
        self.calls = read_jsonl(out / "calls.jsonl")
        self.replies = {(r["key"], r["n"]): r for r in self.calls if r["ev"] == "reply"}
        self.sent = {(r["key"], r["n"]) for r in self.calls if r["ev"] == "sent"}
        self.void = {(r["key"], r["n"]) for r in self.calls if r["ev"] == "refused"}
        self.pending = defaultdict(float)
        self.fh = (out / "calls.jsonl").open("a", encoding="utf-8")

    def write(self, row: dict) -> None:
        with self.lock:
            self.calls.append(row)
            self.fh.write(json.dumps(row, ensure_ascii=False) + "\n")
            self.fh.flush()

    def spent(self, api: str) -> float:
        """USD on Jev since the start; neurons on Workers AI today (UTC)."""
        today = now()[:10]
        usd = sum(r["usd"] for r in self.calls if r["ev"] == "reply" and r["api"] == api
                  and (api == "jev" or r["at"][:10] == today)) + self.pending[api]
        return usd if api == "jev" else usd / NEURON_USD

    def lost(self, key: str) -> bool:
        """A call of this attempt went out and its reply was never recorded."""
        return any(k == key and (k, n) not in self.replies and (k, n) not in self.void for k, n in self.sent)

    def handle(self, system: str, key: str, n: int, msg: dict) -> dict:
        api, model, body = msg["api"], msg["model"], msg["body"]
        digest = sha(json.dumps(body, sort_keys=True, ensure_ascii=False).encode())
        old = self.replies.get((key, n))
        if old:
            if old["request_sha256"] != digest:
                raise Stop(f"{key}: the recorded request differs from today's. The code or the photo changed mid-run.")
            return {"body": old["body"]} if old["ok"] else {"error": old["error"], "status": old["status"]}
        if self.call is None:
            raise Stop(f"{key}: call {n} is not in the record")
        estimate = cost(system, CALL_TOKENS)
        with self.lock:
            limit = self.max_usd if api == "jev" else self.max_neurons
            want = estimate if api == "jev" else estimate / NEURON_USD
            if self.spent(api) + want > limit:
                raise Stop("Jev spending limit reached (--max-usd)" if api == "jev" else
                           "today's Workers AI limit reached (--max-neurons). Run the same command tomorrow.")
            self.pending[api] += estimate
        self.write({"ev": "sent", "key": key, "n": n, "at": now(), "api": api, "model": model,
                    "request_sha256": digest})
        started = time.monotonic()
        try:
            try:
                status, reply = self.call(api, model, body)
                error = None if status == 200 else str(reply.get("error_body", reply))[:1000]
            except RuntimeError:
                raise  # no credentials, or a redirect: nothing was asked
            except Exception as err:  # noqa: BLE001  timeouts and dropped connections
                status, reply, error = None, None, f"{type(err).__name__}: {err}"
            if error is not None and status is not None and refused(api, status, error):
                self.write({"ev": "refused", "key": key, "n": n, "at": now(), "api": api, "status": status,
                            "error": error})
                raise Stop(f"{system} refused the account (HTTP {status}): {error[:300]}")
            tokens = usage_of(reply) if error is None else (0, 0)
            self.write({"ev": "reply", "key": key, "n": n, "at": now(), "api": api, "model": model,
                        "ok": error is None, "status": status, "error": error, "body": reply if error is None else None,
                        "request_sha256": digest, "ms": round(1000 * (time.monotonic() - started)),
                        "tokens": tokens, "usd": cost(system, tokens) if error is None else 0.0})
        except RuntimeError as err:
            self.write({"ev": "refused", "key": key, "n": n, "at": now(), "api": api, "status": None,
                        "error": str(err)})
            raise Stop(str(err)) from None
        finally:
            with self.lock:
                self.pending[api] -= estimate
        return {"body": reply} if error is None else {"error": error, "status": status}


# --- a run ------------------------------------------------------------------

def key_of(system: str, flow: str, case_id: str, attempt: int) -> str:
    return f"{system}/{flow}/{case_id}/{attempt}"


def freeze(cap: Capture, out: Path, bundle: Path, rules_approved: str | None, systems: list, flows: str,
           hashes: str = "not checked") -> dict:
    """What a run is a run of. It may not change until the run is reported."""
    photos = {}
    (out / "prepared").mkdir(exist_ok=True)
    for c in cap.photographed:
        data = prepare(cap.photo(c.case_id))
        (out / "prepared" / f"{c.case_id}.jpg").write_bytes(data)
        photos[c.case_id] = sha(data)
    frozen = {
        "capture_sha256": sha(cap.path.read_bytes()), "photos": photos,
        "shortlists_sha256": sha((out / "shortlists.json").read_bytes()),
        "code_sha256": sha(bundle.read_bytes()),
        "models": {s: SYSTEMS[s]["model"] for s in SYSTEMS},
        "rules_approved": rules_approved,
    }
    path = out / "manifest.json"
    if path.exists():
        old = json.loads(path.read_text(encoding="utf-8"))
        changed = [k for k, v in frozen.items() if old[k] != v and not (k == "rules_approved" and v is None)]
        if changed:
            raise Stop(f"this run started with a different {', '.join(changed)}. Changing it mid-run breaks the "
                       "pre-registration. Undo the change; a new folder is a second run and must be reported as one.")
        old["systems"] = sorted({*old["systems"], *systems})
        old["flows"] = "".join(sorted({*old["flows"], *flows}))
        frozen = old
    else:
        frozen.update(started_at=now(), systems=sorted(systems), flows=flows)
    frozen["hashes"] = hashes
    write_json(path, frozen)
    return frozen


def work_list(cap: Capture, lists: dict, systems: list, flows: str) -> list:
    """Every (system, flow, case) the rules call for. Flow (b) needs a
    shortlist that can be split and (c) a Chinese book, whatever the system."""
    todo = []
    for c in cap.photographed:
        entry = lists["cases"][c.case_id]
        for flow in flows:
            if (flow == "b" and not entry["first_question"]) or (flow == "c" and "zh" not in c.strata):
                continue
            todo += [(s, flow, c.case_id) for s in systems if flow in SYSTEMS[s]["flows"]]
    return sorted(todo, key=lambda job: systems.index(job[0]))


def run(cap: Capture, out: Path, systems: list, flows: str, rec: Recorder, bundle: Path,
        workers: int = 4, retry: bool = False, say=print) -> dict:
    lists = json.loads((out / "shortlists.json").read_text(encoding="utf-8"))
    isbns = {row[3]: row[0] for row in lists["catalogue"] if row[3]}
    runs = read_jsonl(out / "runs.jsonl")
    done = {r["key"]: r for r in runs}
    log = (out / "runs.jsonl").open("a", encoding="utf-8")
    lock, stop, drivers = threading.Lock(), [], queue.SimpleQueue()

    def finish(row: dict) -> None:
        with lock:
            done[row["key"]] = row
            log.write(json.dumps(row, ensure_ascii=False) + "\n")
            log.flush()

    def one(job: tuple) -> None:
        system, flow, case_id = job
        attempt = 1
        while True:
            key = key_of(system, flow, case_id, attempt)
            if key not in done and rec.lost(key):
                # It was asked and the answer was lost. That was the attempt.
                finish({"key": key, "system": system, "flow": flow, "case_id": case_id, "attempt": attempt,
                        "ok": False, "error": "interrupted after the question was sent", "at": now()})
            if key not in done:
                break
            if done[key]["ok"] or not retry or attempt >= 3:
                return
            attempt += 1
        if stop or (attempt > 1 and not retry):
            return
        calls = [0]

        def on_call(msg: dict) -> dict:
            calls[0] += 1
            return rec.handle(system, key, calls[0], msg)

        entry = lists["cases"][case_id]
        driver = drivers.get()
        try:
            reply = driver.ask({"op": "flow", "system": system, "model": SYSTEMS[system]["model"], "flow": flow,
                                "isbns": isbns if system == "clairic" else {},
                                "page": {**cap.typed(case_id), "candidates": entry["candidates"],
                                         "image": str(out / "prepared" / f"{case_id}.jpg")}}, on_call)
        except Stop as err:
            stop.append(str(err))
            driver.close()  # it is waiting for a reply that will not come
            driver = Driver(bundle)
            return
        finally:
            drivers.put(driver)
        finish({"key": key, "system": system, "flow": flow, "case_id": case_id, "attempt": attempt,
                "ok": "result" in reply, "result": reply.get("result"), "error": reply.get("failed"),
                "calls": calls[0], "raw": entry["raw"], "db_queries": entry["db_queries"], "at": now()})

    jobs = work_list(cap, lists, systems, flows)
    for _ in range(workers):
        drivers.put(Driver(bundle))
    try:
        with ThreadPoolExecutor(workers) as pool:
            for i, future in enumerate([pool.submit(one, j) for j in jobs], 1):
                future.result()
                if i % 50 == 0:
                    say(f"{i} of {len(jobs)}")
    finally:
        log.close()
        while not drivers.empty():
            drivers.get().close()
    first = [key_of(*j, 1) in done for j in jobs]
    return {"asked": sum(first), "of": len(jobs), "stopped": stop[0] if stop else None}


def answers(out: Path) -> list:
    """The scorer's rows. A value not determined writes no row: only a model
    that said "not printed" or "none of these" gets an explicit null."""
    lists = json.loads((out / "shortlists.json").read_text(encoding="utf-8"))
    key_by_id = {row[0]: row[1] for row in lists["catalogue"]}
    work_by_id = {str(c["workId"]): c["work_key"] for e in lists["cases"].values() for c in e["candidates"]}
    rows = []
    for r in read_jsonl(out / "runs.jsonl"):
        def add(field, value, r=r):
            rows.append({"system": r["system"], "flow": r["flow"], "case_id": r["case_id"], "field": field,
                         "value": value, "attempt": r["attempt"]})
        res = r.get("result") or {}
        if r["ok"] and res:
            if "editionId" in res:
                add("edition_key", res["editionId"] and key_by_id[res["editionId"]])
            if "workId" in res:
                add("work_key", res["workId"] and work_by_id[res["workId"]])
            for field, value in res.get("fields", {}).items():
                add(field, value)
        if r["flow"] in "ab" and "calls" in r:
            add("candidates_raw", r["raw"])
            if res:
                add("candidates_sent", res["sent"])
            add("subrequests", r["calls"] + OTHER_SUBREQUESTS)
    manifest = json.loads((out / "manifest.json").read_text(encoding="utf-8"))
    for case_id, e in lists["cases"].items():
        top = e["candidates"][0] if e["candidates"] else None
        for flow in manifest["flows"]:
            if (flow == "b" and not e["first_question"]) or (flow == "c" and not e["zh"]):
                continue
            rows.append({"system": BASELINE, "flow": flow, "case_id": case_id, "attempt": 1,
                         "field": "work_key" if flow == "c" else "edition_key",
                         "value": top and (top["work_key"] if flow == "c" else top["edition_key"])})
    return rows


# --- shortlists ------------------------------------------------------------

def build_shortlists(cap: Capture, out: Path, bundle: Path) -> dict:
    got, catalogue = {}, []
    driver = Driver(bundle)

    def item(msg: dict) -> None:
        if "shortlist" in msg:
            got[msg["shortlist"]["case_id"]] = msg["shortlist"]
        else:
            catalogue.extend(msg["catalogue"])
    try:
        reply = driver.ask({"op": "shortlist", "cases": [cap.typed(c.case_id) for c in cap.photographed]},
                           on_item=item)
        if "failed" in reply:
            raise Stop(f"the catalogue could not be read: {reply['failed']}")
        return save_shortlists(cap, out, got, catalogue, driver)
    finally:
        driver.close()


def save_shortlists(cap: Capture, out: Path, got: dict, catalogue: list, driver: Driver) -> dict:
    keys = {row[0]: (row[1], row[2]) for row in catalogue}
    cases = {}
    for c in cap.photographed:
        entry = got[c.case_id]
        for cand in entry["candidates"]:
            cand["edition_key"], cand["work_key"] = keys[cand["editionId"]]
        cases[c.case_id] = {
            "candidates": entry["candidates"], "raw": entry["raw"], "db_queries": entry["db_queries"],
            "zh": "zh" in c.strata,
            "first_question": driver.ask({"op": "first_question", "candidates": entry["candidates"]})["result"],
        }
    lists = {"made_at": now(), "cases": cases, "catalogue": sorted(catalogue, key=lambda r: int(r[0]))}
    write_json(out / "shortlists.json", lists)
    return lists


def ceiling(cap: Capture, lists: dict) -> dict:
    """The best score any model could get: the right edition or work has to be
    on the list it chooses from (or the book has to be in no list at all)."""
    in_catalogue = {"edition_key": {scorer.key_tail(r[1]) for r in lists["catalogue"]},
                    "work_key": {scorer.key_tail(r[2]) for r in lists["catalogue"]}}
    out = {}
    for flow, field in (("a", "edition_key"), ("b", "edition_key"), ("c", "work_key")):
        rows = defaultdict(Counter)
        for c in cap.photographed:
            e = lists["cases"][c.case_id]
            if field in c.capture_errors or (flow == "b" and not e["first_question"]) or (flow == "c" and not e["zh"]):
                continue
            truth = c.truth[field]
            tail = truth and scorer.key_tail(truth)
            kind = ("no_reference" if truth is None else
                    "on_shortlist" if tail in {scorer.key_tail(x[field]) for x in e["candidates"]} else
                    "in_catalogue_only" if tail in in_catalogue[field] else "not_in_catalogue")
            for s in c.strata & {"all", *scorer.PLAN_STRATA}:
                rows[s][kind] += 1
        out[flow] = {s: {**n, "n": sum(n.values()),
                         "best_possible": round((n["on_shortlist"] + n["no_reference"]) / sum(n.values()), 4)}
                     for s, n in rows.items()}
    return out


def ceiling_text(best: dict) -> list:
    lines = []
    for flow, strata in best.items():
        for s, n in strata.items():
            lines.append(f"flow {flow} {s:<8} best possible {n['best_possible']:.0%} of {n['n']}: "
                         f"{n.get('on_shortlist', 0)} on the shortlist, {n.get('no_reference', 0)} with no reference, "
                         f"{n.get('in_catalogue_only', 0)} in the catalogue but not shortlisted, "
                         f"{n.get('not_in_catalogue', 0)} not in the catalogue")
    return lines


# --- command line -----------------------------------------------------------

def main(argv=None, call=live_call) -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = ap.add_subparsers(dest="cmd", required=True)
    for name in ("check", "shortlist", "run", "verify", "report"):
        p = sub.add_parser(name)
        p.add_argument("capture", type=Path)
        p.add_argument("--out", type=Path, help="run folder (default: b-photo-run beside the capture file)")
        p.add_argument("--hashes", type=Path, default=HASHES)
        if name == "check":
            p.add_argument("--write-hashes", action="store_true",
                           help="record the hash of every new photo, to commit the day it is taken")
        if name == "run":
            p.add_argument("--systems", default=",".join(SYSTEMS))
            p.add_argument("--flows", default="abc")
            p.add_argument("--max-usd", type=float, default=1.0, help="limit on Jev for the whole run")
            p.add_argument("--max-neurons", type=int, default=6000,
                           help="Workers AI limit per UTC day; the live site shares the free 10,000")
            p.add_argument("--workers", type=int, default=4)
            p.add_argument("--retry-failed", action="store_true",
                           help="ask failed cases again, as attempt 2 or 3: recorded, never scored (PR-4)")
            p.add_argument("--rules-approved", metavar="DATE",
                           help="the date the owner approved the numbers marked (proposed); needed to start")
    p = sub.add_parser("rehearse")
    p.add_argument("folder", type=Path)
    p.add_argument("--books", type=int, default=12)
    args = ap.parse_args(argv)
    if args.cmd == "rehearse":
        return cmd_rehearse(args.folder, args.books)
    cap = Capture(args.capture)
    out = args.out or args.capture.parent / "b-photo-run"
    out.mkdir(parents=True, exist_ok=True)
    try:
        if args.cmd == "check":
            return cmd_check(cap, args)
        bundle = build_driver(out)
        if args.cmd == "shortlist":
            if (out / "manifest.json").exists():
                raise Stop("this run has started; its shortlists are frozen")
            if not os.environ.get("DATABASE_URL"):
                raise Stop("set DATABASE_URL (it is only read)")
            print("\n".join(ceiling_text(ceiling(cap, build_shortlists(cap, out, bundle)))))
            return 0
        if not (out / "shortlists.json").exists():
            raise Stop("run `shortlist` first")
        if args.cmd == "run":
            return cmd_run(cap, args, out, bundle, call)
        if args.cmd == "verify":
            return cmd_verify(cap, out, bundle)
        import report
        print(report.write(cap, out))
        return 0
    except Stop as err:
        print(f"stopped: {err}", file=sys.stderr)
        return 2


def cmd_rehearse(folder: Path, books: int) -> int:
    if folder.exists() and any(folder.iterdir()):
        print(f"stopped: {folder} is not empty", file=sys.stderr)
        return 2
    entries, catalogue = synthetic.make(folder, books)
    out = folder / "b-photo-run"
    out.mkdir()
    driver = Driver(build_driver(out))
    try:
        save_shortlists(Capture(folder / "capture.csv"), out, entries, catalogue, driver)
    finally:
        driver.close()
    print(f"{books} generated pages in {folder}. Now: run, verify and report on {folder / 'capture.csv'}")
    return 0


def cmd_check(cap: Capture, args) -> int:
    r = readiness(cap)
    print(f"{len(cap.photographed)} photos of {r['books']} books")
    for s, n in r["strata"].items():
        print(f"  {s:<8} {n['have']:>4} of {n['need']}" + (f"   {n['missing']} to go" if n["missing"] else "   enough"))
    for title, found in (("retake or fix", r["problems"]), ("fix in the capture file", r["capture_errors"]),
                         ("not counted (date)", r["excluded_by_date"])):
        if found:
            print(f"{title}:")
            for row in (found.items() if isinstance(found, dict) else ((f["case_id"], f["reason"]) for f in found)):
                print(f"  {row[0]}: {row[1]}")
    if args.write_hashes:
        committed = json.loads(args.hashes.read_text(encoding="utf-8")) if args.hashes.exists() else {}
        check_hashes(cap, r["hashes"], args.hashes)
        write_json(args.hashes, {**r["hashes"], **committed})
        print(f"hashes written to {args.hashes}; commit it today")
    else:
        print(f"hashes: {check_hashes(cap, r['hashes'], args.hashes)}")
    return 1 if r["problems"] or r["capture_errors"] else 0


def cmd_run(cap: Capture, args, out: Path, bundle: Path, call) -> int:
    systems = [s.strip() for s in args.systems.split(",") if s.strip()]
    if set(systems) - set(SYSTEMS) or set(args.flows) - set("abc"):
        raise Stop(f"systems are {', '.join(SYSTEMS)}; flows are a, b and c")
    started = (out / "manifest.json").exists()
    if not started and not (args.capture.parent / synthetic.MARKER).exists():
        if not args.rules_approved:
            raise Stop("the owner has to approve the numbers marked (proposed) in PREREGISTRATION.md before "
                       "anything is scored. Then pass --rules-approved with that date.")
        try:
            approved = datetime.strptime(args.rules_approved, "%Y-%m-%d").date().isoformat()
        except ValueError:
            raise Stop("--rules-approved takes a date such as 2027-01-15") from None
        if cap.proof["earliest"] and approved > str(cap.proof["earliest"]):
            print(f"note: approved {approved}, after the first photo ({cap.proof['earliest']}); "
                  "RESULTS.md will say so")
    hashes = {c.case_id: sha(cap.photo(c.case_id).read_bytes()) for c in cap.photographed}
    proof = check_hashes(cap, hashes, args.hashes)
    print(f"hashes: {proof}")
    freeze(cap, out, bundle, args.rules_approved, systems, args.flows, proof)
    rec = Recorder(out, call, args.max_usd, args.max_neurons)
    done = run(cap, out, systems, args.flows, rec, bundle, args.workers, args.retry_failed)
    print(f"{done['asked']} of {done['of']} asked; Jev ${rec.spent('jev'):.4f} in all, "
          f"Workers AI {rec.spent('workers_ai'):.0f} neurons today")
    if done["stopped"]:
        raise Stop(f"{done['stopped']} Nothing is lost: the same command carries on.")
    return 0


def cmd_verify(cap: Capture, out: Path, bundle: Path) -> int:
    """Replays the recorded replies through the code, with no network."""
    import tempfile
    runs = [r for r in read_jsonl(out / "runs.jsonl") if "calls" in r]
    if sha(bundle.read_bytes()) != json.loads((out / "manifest.json").read_text(encoding="utf-8"))["code_sha256"]:
        raise Stop("the code is not the code this run used; check out the commit it ran on")
    lists = json.loads((out / "shortlists.json").read_text(encoding="utf-8"))
    isbns = {row[3]: row[0] for row in lists["catalogue"] if row[3]}
    with tempfile.TemporaryDirectory() as tmp:
        rec = Recorder(Path(tmp), None)
        rec.replies = {(r["key"], r["n"]): r for r in read_jsonl(out / "calls.jsonl") if r["ev"] == "reply"}
        driver, wrong = Driver(bundle), []
        try:
            for r in runs:
                n = [0]

                def on_call(msg, r=r, n=n):
                    n[0] += 1
                    return rec.handle(r["system"], r["key"], n[0], msg)
                got = driver.ask({"op": "flow", "system": r["system"], "model": SYSTEMS[r["system"]]["model"],
                                  "flow": r["flow"], "isbns": isbns if r["system"] == "clairic" else {},
                                  "page": {**cap.typed(r["case_id"]),
                                           "candidates": lists["cases"][r["case_id"]]["candidates"],
                                           "image": str(out / "prepared" / f"{r['case_id']}.jpg")}}, on_call)
                if got.get("result") != r.get("result") or got.get("failed") != r.get("error"):
                    wrong.append(r["key"])
        finally:
            driver.close()
    print(f"{len(runs) - len(wrong)} of {len(runs)} answers follow from the recorded replies")
    for k in wrong:
        print(f"  differs: {k}")
    return 1 if wrong else 0


if __name__ == "__main__":
    sys.exit(main())

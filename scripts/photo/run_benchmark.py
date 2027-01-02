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
import fcntl
import math
import re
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
    tmp = path.with_suffix(path.suffix + ".tmp")
    tmp.write_text(json.dumps(value, ensure_ascii=False, indent=1, sort_keys=True) + "\n", encoding="utf-8")
    tmp.replace(path)


def repair_jsonl(path: Path) -> None:
    """A crash can leave a half-written last line; terminate it so the next
    appended record is not concatenated onto the fragment and lost too."""
    if path.exists() and path.stat().st_size:
        with path.open("rb+") as f:
            f.seek(-1, 2)
            if f.read(1) != b"\n":
                f.write(b"\n")


# --- the capture file and its photos ------------------------------------

class Capture:
    def __init__(self, path: Path, not_before: str = scorer.NOT_BEFORE):
        self.path = path
        self.cases, self.proof, self.examples = scorer.load_truth(path, not_before=not_before)
        with path.open(encoding="utf-8-sig", newline="") as f:
            self.rows = {r["case_id"].strip(): r for r in csv.DictReader(f)}
        self.photographed = [c for c in self.cases.values() if c.photographed]

    def photo(self, case_id: str) -> Path:
        base = self.path.parent.absolute()
        path = (base / self.rows[case_id]["photo_file"].strip()).absolute()
        if not path.is_relative_to(base):
            raise ValueError(f"{case_id}: photo_file escapes the capture folder")
        return path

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

def node_env(database: bool = False) -> dict:
    """Node gets only what it needs; DATABASE_URL only for shortlist."""
    env = {k: os.environ[k] for k in ("PATH", "HOME", "LANG", "TZ") if k in os.environ}
    if database and os.environ.get("DATABASE_URL"):
        env["DATABASE_URL"] = os.environ["DATABASE_URL"]
    return env


def build_driver(out: Path) -> Path:
    bundle = out / "driver.mjs"
    tmp = out / "driver.mjs.tmp"
    subprocess.run([str(REPO / "node_modules/.bin/esbuild"), str(HERE / "driver.ts"), "--bundle",
                    "--platform=node", "--format=esm", "--log-level=warning", f"--outfile={tmp}",
                    "--banner:js=import{createRequire}from'module';const require=createRequire(import.meta.url);"],
                   check=True, cwd=REPO, env=node_env())
    tmp.replace(bundle)
    return bundle


class Driver:
    def __init__(self, bundle: Path, database: bool = False):
        self.p = subprocess.Popen(["node", str(bundle)], stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                  text=True, encoding="utf-8", env=node_env(database))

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

    class NoRedirect(urllib.request.HTTPRedirectHandler):
        def redirect_request(self, *args, **kwargs):
            return None  # never forward the Authorization header elsewhere

    try:
        with urllib.request.build_opener(NoRedirect).open(req, timeout=TIMEOUT_S) as r:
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
    u = reply.get("usage") if isinstance(reply, dict) else None
    if not isinstance(u, dict):
        return (None, None)
    return (u.get("input_tokens", u.get("prompt_tokens")), u.get("output_tokens", u.get("completion_tokens")))


def cost(system: str, tokens: tuple) -> float:
    rate = SYSTEMS[system]["usd"]
    known = [t if isinstance(t, (int, float)) and not isinstance(t, bool) and math.isfinite(t) and t >= 0
             else CALL_TOKENS[i] for i, t in enumerate(tokens)]
    return sum(t * r for t, r in zip(known, rate)) / 1e6


class Recorder:
    """Writes every call before it is sent and every reply as it arrives, so
    a run can stop anywhere, and enforces the spending limits."""

    def __init__(self, out: Path, call=live_call, max_usd: float = 1.0, max_neurons: int = 6000):
        self.out, self.call, self.max_usd, self.max_neurons = out, call, max_usd, max_neurons
        self.lock = threading.Lock()
        repair_jsonl(out / "calls.jsonl")
        self.calls = read_jsonl(out / "calls.jsonl")
        self.replies = {(r["key"], r["n"]): r for r in self.calls if r["ev"] == "reply"}
        self.sent = Counter((r["key"], r["n"]) for r in self.calls if r["ev"] == "sent")
        self.void = Counter((r["key"], r["n"]) for r in self.calls if r["ev"] == "refused")
        self.pending = defaultdict(float)
        self.fh = (out / "calls.jsonl").open("a", encoding="utf-8")

    def write(self, row: dict) -> None:
        with self.lock:
            self.calls.append(row)
            if row["ev"] == "reply":
                self.replies[(row["key"], row["n"])] = row
            elif row["ev"] == "sent":
                self.sent[(row["key"], row["n"])] += 1
            elif row["ev"] == "refused":
                self.void[(row["key"], row["n"])] += 1
            self.fh.write(json.dumps(row, ensure_ascii=False) + "\n")
            self.fh.flush()
            os.fsync(self.fh.fileno())

    def spent(self, api: str) -> float:
        """USD on Jev since the start; neurons on Workers AI today (UTC)."""
        today = now()[:10]
        usd = sum(r["usd"] for r in self.calls if r["ev"] == "reply" and r["api"] == api
                  and (api == "jev" or r["at"][:10] == today)) + self.pending[api]
        return usd if api == "jev" else usd / NEURON_USD

    def lost(self, key: str) -> bool:
        """A call of this attempt went out and its reply was never recorded.
        Counted, not set-based: a refused call that is resent and then lost
        must not be masked by the earlier refusal."""
        return any(k == key and count > (1 if (k, n) in self.replies else 0) + self.void[(k, n)]
                   for (k, n), count in self.sent.items())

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
                if not isinstance(reply, dict):
                    status, error = None, f"reply was not an object: {reply!r}"[:1000]
                else:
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
                        "tokens": tokens,
                        # A timeout may still have been charged; count the estimate.
                        "usd": cost(system, tokens) if error is None else (estimate if status is None else 0.0)})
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


CASE_ID_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$")


def freeze(cap: Capture, out: Path, bundle: Path, rules_approved: str | None, systems: list, flows: str,
           hashes: str = "not checked", rehearsal: bool = False) -> dict:
    """What a run is a run of. It may not change until the run is reported.
    Prepared photos are only written after the fingerprint checks out, so a
    rejected resume cannot overwrite the images the record was made from."""
    prepared, photos = {}, {}
    for c in cap.photographed:
        if not CASE_ID_RE.match(c.case_id):
            raise Stop(f"case_id {c.case_id!r} is not a safe file name")
        prepared[c.case_id] = prepare(cap.photo(c.case_id))
        photos[c.case_id] = sha(prepared[c.case_id])
    frozen = {
        "capture_sha256": sha(cap.path.read_bytes()), "photos": photos,
        "shortlists_sha256": sha((out / "shortlists.json").read_bytes()),
        "code_sha256": sha(bundle.read_bytes()),
        "models": {s: SYSTEMS[s]["model"] for s in SYSTEMS},
        "rules_approved": rules_approved,
        "rehearsal": rehearsal,
    }
    path = out / "manifest.json"
    if path.exists():
        old = json.loads(path.read_text(encoding="utf-8"))
        changed = [k for k, v in frozen.items()
                   if k in old and old[k] != v and not (k == "rules_approved" and v is None)]
        if changed:
            raise Stop(f"this run started with a different {', '.join(changed)}. Changing it mid-run breaks the "
                       "pre-registration. Undo the change; a new folder is a second run and must be reported as one.")
        old["systems"] = sorted({*old["systems"], *systems})
        old["flows"] = "".join(sorted({*old["flows"], *flows}))
        if hashes == "none committed" and old.get("hashes") not in (None, "none committed"):
            hashes = old["hashes"]  # never downgrade the recorded proof on resume
        frozen = old
    else:
        frozen.update(started_at=now(), systems=sorted(systems), flows=flows)
    (out / "prepared").mkdir(exist_ok=True)
    for case_id, data in prepared.items():
        (out / "prepared" / f"{case_id}.jpg").write_bytes(data)
    frozen["hashes"] = hashes
    write_json(path, frozen)
    return frozen


def check_frozen(cap: Capture, out: Path, bundle: Path | None = None) -> dict:
    """Refuse to verify or report a run whose inputs no longer match the
    manifest it was frozen with."""
    manifest = json.loads((out / "manifest.json").read_text(encoding="utf-8"))
    checks = {"capture_sha256": sha(cap.path.read_bytes()),
              "shortlists_sha256": sha((out / "shortlists.json").read_bytes())}
    if bundle is not None:
        checks["code_sha256"] = sha(bundle.read_bytes())
    changed = [k for k, v in checks.items() if manifest.get(k) != v]
    for case_id, want in manifest.get("photos", {}).items():
        prepared = out / "prepared" / f"{case_id}.jpg"
        if not prepared.exists() or sha(prepared.read_bytes()) != want:
            changed.append(f"prepared/{case_id}.jpg")
    if changed:
        raise Stop(f"this run was frozen with a different {', '.join(changed)}; "
                   "undo the change before verifying or reporting it")
    return manifest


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
    repair_jsonl(out / "runs.jsonl")
    runs = read_jsonl(out / "runs.jsonl")
    if len({r["key"] for r in runs}) != len(runs):
        raise Stop("runs.jsonl holds duplicate keys; the record is corrupt")
    attempts = {(r["system"], r["flow"], r["case_id"]): sorted(
        x["attempt"] for x in runs if (x["system"], x["flow"], x["case_id"]) == (r["system"], r["flow"], r["case_id"]))
        for r in runs}
    if any(a != list(range(1, len(a) + 1)) for a in attempts.values()):
        raise Stop("runs.jsonl holds an attempt with no first attempt; the record is corrupt")
    done = {r["key"]: r for r in runs}
    log = (out / "runs.jsonl").open("a", encoding="utf-8")
    lock, stop, drivers = threading.Lock(), [], queue.SimpleQueue()

    def finish(row: dict) -> None:
        with lock:
            done[row["key"]] = row
            log.write(json.dumps(row, ensure_ascii=False) + "\n")
            log.flush()
            os.fsync(log.fileno())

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
        except Exception as err:  # noqa: BLE001  Stop, or a desynced driver
            stop.append(str(err) if isinstance(err, Stop) else f"{type(err).__name__}: {err}")
            driver.close()  # it may be waiting for a reply that will not come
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
    recorded = read_jsonl(out / "runs.jsonl")
    if len({r["key"] for r in recorded}) != len(recorded):
        raise Stop("runs.jsonl holds duplicate keys; the record is corrupt")
    for r in recorded:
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
    driver = Driver(bundle, database=True)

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
    lists = {"made_at": now(), "capture_sha256": sha(cap.path.read_bytes()),
             "cases": cases, "catalogue": sorted(catalogue, key=lambda r: int(r[0]))}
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
            p.add_argument("--allow-incomplete", action="store_true",
                           help="start before the pre-registered minima are met (first attempts are still spent)")
    p = sub.add_parser("rehearse")
    p.add_argument("folder", type=Path)
    p.add_argument("--books", type=int, default=12)
    args = ap.parse_args(argv)
    if args.cmd == "rehearse":
        return cmd_rehearse(args.folder, args.books)
    cap = Capture(args.capture)
    out = args.out or args.capture.parent / "b-photo-run"
    out.mkdir(parents=True, exist_ok=True)
    lock_fh = None
    try:
        if args.cmd == "check":
            return cmd_check(cap, args)
        # One process per run folder: two would double-ask and split the caps.
        lock_fh = (out / ".lock").open("w")
        try:
            fcntl.flock(lock_fh, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            raise Stop(f"another benchmark process is using {out}") from None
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
    finally:
        if lock_fh is not None:
            lock_fh.close()


def cmd_rehearse(folder: Path, books: int) -> int:
    if books < 2:
        print("stopped: --books must be at least 2", file=sys.stderr)
        return 2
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
    if (not systems or len(set(systems)) != len(systems) or set(systems) - set(SYSTEMS)
            or not args.flows or len(set(args.flows)) != len(args.flows) or set(args.flows) - set("abc")):
        raise Stop(f"systems are {', '.join(SYSTEMS)}; flows are a, b and c, each at most once")
    if args.workers < 1 or not math.isfinite(args.max_usd) or args.max_usd < 0 or args.max_neurons < 0:
        raise Stop("--workers must be at least 1 and the spending limits finite and nonnegative")
    lists = json.loads((out / "shortlists.json").read_text(encoding="utf-8"))
    if lists.get("capture_sha256") not in (None, sha(cap.path.read_bytes())):
        raise Stop("the capture file changed since `shortlist`; run `shortlist` again before asking")
    started = (out / "manifest.json").exists()
    rehearsal = (args.capture.parent / synthetic.MARKER).exists()
    if started:
        old = json.loads((out / "manifest.json").read_text(encoding="utf-8"))
        if "rehearsal" in old and old["rehearsal"] != rehearsal:
            raise Stop("this run started as a rehearsal" if old["rehearsal"] else
                       "this run did not start as a rehearsal")
    if not started and not rehearsal:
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
    if not rehearsal:
        r = readiness(cap)
        if r["problems"] or r["capture_errors"]:
            raise Stop("the shelf is not ready: run `check` and fix "
                       + ", ".join([*r["problems"], *r["capture_errors"]]))
        short = [s for s, n in r["strata"].items() if n["missing"]]
        if short and not started and not args.allow_incomplete:
            raise Stop(f"the pre-registered minima are not met ({', '.join(short)}); starting now spends "
                       "first attempts on a partial shelf. Pass --allow-incomplete to do it anyway.")
    hashes = {c.case_id: sha(cap.photo(c.case_id).read_bytes()) for c in cap.photographed}
    proof = check_hashes(cap, hashes, args.hashes)
    print(f"hashes: {proof}")
    freeze(cap, out, bundle, args.rules_approved, systems, args.flows, proof, rehearsal=rehearsal)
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
    check_frozen(cap, out, bundle)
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
                try:
                    got = driver.ask({"op": "flow", "system": r["system"], "model": SYSTEMS[r["system"]]["model"],
                                      "flow": r["flow"], "isbns": isbns if r["system"] == "clairic" else {},
                                      "page": {**cap.typed(r["case_id"]),
                                               "candidates": lists["cases"][r["case_id"]]["candidates"],
                                               "image": str(out / "prepared" / f"{r['case_id']}.jpg")}}, on_call)
                except Exception:  # noqa: BLE001  a missing/mismatched recorded call is a difference
                    wrong.append(r["key"])
                    driver.close()
                    driver = Driver(bundle)
                    continue
                recorded = sum(1 for (k, _n) in rec.replies if k == r["key"])
                if (got.get("result") != r.get("result") or got.get("failed") != r.get("error")
                        or n[0] != recorded):
                    wrong.append(r["key"])
        finally:
            driver.close()
    print(f"{len(runs) - len(wrong)} of {len(runs)} answers follow from the recorded replies")
    for k in wrong:
        print(f"  differs: {k}")
    return 1 if wrong else 0


if __name__ == "__main__":
    sys.exit(main())

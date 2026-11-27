"""Render the P4 Act 1 architecture as a UML component diagram (SVG).

Output: docs/p4-architecture.svg (embedded in plan §16.0).

What the diagram commits to, so it stays readable AND useful:
- Packages are the five deployment/ownership boundaries (browser SPA,
  Worker, Supabase Postgres, external services, offline VM pipeline).
- Components are real modules or table groups, named by their repo
  path, so an agent can go from a box straight to the code.
- Edges are real dependencies only (checked against the Worker's
  import graph and the RPC wiring on 2026-11-25), not "talks to"
  decoration. Fan-in that would add a dozen arrows (every db/* module
  -> db/client.ts) is stated once in text instead.
- Risks are numbered markers on the component they constrain, keyed
  in the side panel: the constraint stays next to the code it binds
  without filling the canvas with notes.
- Dashed components are planned work packages (plan §16.3), labelled
  with the WP that builds them; red chips mark what is built but not
  live (including wave-1 modules that have no caller yet).

Usage: python scripts/docs/make_architecture_svg.py [--out docs/p4-architecture.svg]
Standard library only.
"""

from __future__ import annotations

import argparse
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from visual_style import (AMBER, AMBER_BG, BG, BLUE, BOX, DIM, EDGE, GREEN,  # noqa: E402
                          LIVE_DB_VERIFIED_DATE, PANEL, RED, RED_BG,
                          STATUS_DATE, SUB, TEAL, TEXT, VIOLET, escape,
                          marker, svg_open)

W, H = 1500, 1000
PKG, PKG_EDGE = PANEL, EDGE

# Layer accent colours (package title + box stroke).
L_BROWSER = "#79c0ff"
L_WORKER = "#f0883e"
L_DB = "#56d364"
L_EXT = "#d2a8ff"
L_OFF = "#e3b341"

out: list[str] = []


def add(s: str) -> None:
    out.append(s)


def t(x, y, s, size=11.5, fill=SUB, weight="normal", anchor="start", italic=False):
    st = ' font-style="italic"' if italic else ""
    add(f'<text x="{x}" y="{y}" font-size="{size}" fill="{fill}" '
        f'font-weight="{weight}" text-anchor="{anchor}"{st}>{escape(s)}</text>')


def package(x, y, w, h, name, accent, stereo):
    # UML package: tab + body.
    add(f'<path d="M{x} {y + 22} V{y} H{x + 210} V{y + 22}" fill="{PKG}" '
        f'stroke="{accent}" stroke-width="1.4"/>')
    add(f'<rect x="{x}" y="{y + 22}" width="{w}" height="{h - 22}" rx="6" '
        f'fill="{PKG}" stroke="{accent}" stroke-width="1.4"/>')
    t(x + 10, y + 16, name, 13, accent, "bold")
    t(x + w - 10, y + 16, stereo, 10.5, DIM, anchor="end", italic=True)


def component(x, y, w, h, title, lines=(), accent=PKG_EDGE, planned=None,
              chip=None, chip_col=RED, icon=True):
    dash = ' stroke-dasharray="6 4"' if planned else ""
    stroke = AMBER if planned else accent
    add(f'<rect x="{x}" y="{y}" width="{w}" height="{h}" rx="5" fill="{BOX}" '
        f'stroke="{stroke}" stroke-width="1.3"{dash}/>')
    if icon:  # UML component icon, top-right
        ix, iy = x + w - 20, y + 7
        add(f'<rect x="{ix}" y="{iy}" width="12" height="14" fill="none" '
            f'stroke="{DIM}" stroke-width="1"/>')
        add(f'<rect x="{ix - 3}" y="{iy + 3}" width="6" height="3" fill="{BOX}" '
            f'stroke="{DIM}" stroke-width="1"/>')
        add(f'<rect x="{ix - 3}" y="{iy + 8}" width="6" height="3" fill="{BOX}" '
            f'stroke="{DIM}" stroke-width="1"/>')
    t(x + 9, y + 17, title, 12, TEXT, "bold")
    for i, line in enumerate(lines):
        t(x + 9, y + 33 + i * 14, line, 10.8, SUB)
    if planned:
        bw = 8 + 6.4 * len(planned)
        add(f'<rect x="{x + w - bw - 30}" y="{y + 6}" width="{bw:.0f}" height="16" '
            f'rx="8" fill="{AMBER_BG}" stroke="{AMBER}"/>')
        t(x + w - 30 - bw / 2, y + 17.5, planned, 9.5, AMBER, "bold", "middle")
    if chip:
        cw = 8 + 6.0 * len(chip)
        add(f'<rect x="{x + w - cw - 6}" y="{y + h - 21}" width="{cw:.0f}" '
            f'height="16" rx="8" fill="{RED_BG}" stroke="{chip_col}"/>')
        t(x + w - 6 - cw / 2, y + h - 9.5, chip, 9.5, chip_col, "bold", "middle")


def risk(x, y, n):
    add(f'<circle cx="{x}" cy="{y}" r="9" fill="{RED_BG}" stroke="{RED}" '
        f'stroke-width="1.3"/>')
    t(x, y + 4, str(n), 10.5, RED, "bold", "middle")


def edge(d, label=None, lx=0, ly=0, kind="call", anchor="middle", rot=False):
    col = {"call": BLUE, "flow": TEAL, "plan": AMBER}[kind]
    dash = ' stroke-dasharray="5 4"' if kind in ("flow", "plan") else ""
    mk = {"call": "a-call", "flow": "a-flow", "plan": "a-plan"}[kind]
    add(f'<path d="{d}" fill="none" stroke="{col}" stroke-width="1.5"{dash} '
        f'marker-end="url(#{mk})"/>')
    if label and rot:
        # Vertical label for edges that run through a narrow gutter.
        wdt = 6.1 * len(label) + 8
        add(f'<g transform="translate({lx},{ly}) rotate(-90)">'
            f'<rect x="{-wdt / 2:.0f}" y="-11" width="{wdt:.0f}" height="15" '
            f'rx="3" fill="{BG}"/>'
            f'<text x="0" y="0" font-size="10.3" fill="{col}" '
            f'text-anchor="middle">{escape(label)}</text></g>')
    elif label:
        # Label with a background plate so it never sits on a line.
        wdt = 6.1 * len(label) + 8
        bx = lx - wdt / 2 if anchor == "middle" else (lx - 4 if anchor == "start" else lx - wdt + 4)
        add(f'<rect x="{bx:.0f}" y="{ly - 11}" width="{wdt:.0f}" height="15" '
            f'rx="3" fill="{BG}" opacity="0.92"/>')
        t(lx, ly, label, 10.3, col, anchor=anchor)


def build() -> str:
    add(svg_open(W, H, "P4 Act 1 architecture — UML component view",
                 f"As built after PRs 1-7 and wave 1 and its fixes, #81-#91 ({STATUS_DATE}): React SPA calls the "
                 "Cloudflare Worker over Connect RPC; the Worker resolves identity "
                 "(Path A join, Path B propose-only) over Supabase Postgres through "
                 "Hyperdrive; an offline VM pipeline builds the reference slice, "
                 "benchmarks and fitted model. Wave-1 modules without a caller carry a red "
                 "chip; the remaining PR 8 and follow-up components are dashed."))
    add("<defs>" + "".join(marker(m, c, filled=False) for m, c in
                           (("a-call", BLUE), ("a-flow", TEAL), ("a-plan", AMBER)))
        + "</defs>")
    add(f'<rect width="{W}" height="{H}" fill="{BG}"/>')
    t(20, 34, "P4 Act 1 — architecture (UML component view)", 21, TEXT, "bold")
    t(20, 55, f"As built after PRs 1–7 + wave 1 + fixes (#81–#91), {STATUS_DATE} · boxes name repo paths · "
      "dashed = planned work package (plan §16.3) · red chip = built, not live · "
      "①–⑥ = risk constraints, keyed bottom-left", 12, SUB)

    # ------------------------------------------------------------ Browser
    package(20, 72, 290, 628, "Browser · React SPA", L_BROWSER, "«frontend/src»")
    component(34, 110, 262, 46, "App.tsx", ("view state, no router",), L_BROWSER)
    component(34, 166, 262, 46, "Storefront (P3 parity)",
              ("BookCard · FilterPanel · Cart",), L_BROWSER)
    component(34, 222, 262, 60, "Work surfaces (PR 3/6)",
              ("WorkPage · CreationPage", "ReversibilityDemo (flagged)"), L_BROWSER)
    component(34, 292, 262, 60, "AddBookForm (PR 5/6)",
              ("assisted entry: 'is it one of these?'", "genre + description"),
              L_BROWSER)
    component(34, 362, 262, 60, "ReviewBand (PR 5)",
              ("evidence bands per proposal", "owner confirms / rejects"), L_BROWSER)
    component(34, 432, 262, 60, "components/photo/ (#87)",
              ("HEIC→JPEG · strip EXIF/GPS", "bake rotation · resize"),
              L_BROWSER, chip="not mounted (8E)")
    component(34, 590, 262, 62, "api/client.ts",
              ("Connect-ES client over gen/", "(protoc-gen-es, pinned)"), L_BROWSER)
    # all UI components -> client (one bus line)
    add(f'<line x1="22" y1="133" x2="22" y2="621" stroke="{BLUE}" stroke-width="1.5"/>')
    for y in (133, 189, 252, 322, 392):
        add(f'<line x1="22" y1="{y}" x2="34" y2="{y}" stroke="{BLUE}" stroke-width="1.5"/>')
    t(40, 506, "photo/upload.ts → POST /api/photos (raw JPEG)", 10.5, DIM, italic=True)
    edge("M22 621 H32", kind="call")
    t(40, 520, "every view calls the Worker only", 10.5, DIM, italic=True)
    t(40, 534, "through api/client.ts (bus line, left)", 10.5, DIM, italic=True)
    t(40, 556, "covers: hotlinked from", 10.5, DIM, italic=True)
    t(40, 570, "covers.openlibrary.org, never rehosted", 10.5, DIM, italic=True)

    # ------------------------------------------------------------ Worker
    package(340, 72, 570, 628, "Cloudflare Worker", L_WORKER,
            "«worker/src» · Workers Free")
    risk(564, 83, 1)
    LX, RX, CW = 356, 640, 256
    component(LX, 110, CW, 60, "index.ts",
              ("fetch → assets · Connect · /api/photos", "scheduled */15 → runSweep"),
              L_WORKER)
    component(RX, 110, CW, 60, "connect-app.ts + auth/",
              ("Basic auth · store-checker", "LOGIN_RATE_LIMITER (+ /api/photos)"),
              L_WORKER)
    component(LX, 196, CW, 74, "MerchantService",
              ("services/merchant.ts", "AddBook · LookupBookByISBN",
               "Suggest… · ListReviewBand · Assert…"), L_WORKER)
    risk(LX + CW - 34, 214, 2)
    component(RX, 196, CW, 74, "CustomerService",
              ("services/customer.ts", "P3 reads/writes · GetWork",
               "Creations · DemoSplit/Rejoin"), L_WORKER)
    component(LX, 300, CW, 118, "Identity engine",
              ("db/identity.ts — Path A: ISBN join +",
               "  lying-ISBN agreement guard",
               "db/pathb.ts — Path B rank + assert",
               "db/tasks.ts + sweep.ts — SKIP LOCKED",
               "  claim loop, priority order"), L_WORKER)
    risk(LX + CW - 34, 318, 3)
    component(RX, 300, CW, 118, "Read models",
              ("db/works.ts — GetWork over current",
               "  links (automatic or confirmed)",
               "db/creations.ts — born-identified",
               "db/demo.ts — WORK_DEMO_ENABLED",
               "db/queries.ts — P3 parity SQL"), L_WORKER)
    component(LX, 446, 122, 76, "identity/",
              ("isbn13 · agreement", "opencc · ubn", "(pure, no I/O)"),
              L_WORKER, icon=False)
    risk(LX + 110, 458, 6)
    component(LX + 134, 446, 122, 76, "external/",
              ("open-library ≤3 rps", "google-books", "(transient only)"),
              L_WORKER, icon=False)
    component(RX, 446, CW, 76, "ai/",
              ("runs.ts — ai_runs ledger", "prompts.ts — prompt registry",
               "embeddings.ts — bge-m3, no caller yet"), L_WORKER)
    component(LX, 548, 540, 46, "db/client.ts — postgres.js over HYPERDRIVE",
              ("every db/* module and ai/runs.ts query through this one client",),
              L_WORKER)
    component(LX, 614, 330, 70, "Wave 1, built (#85 #86 #87)",
              ("ai/jev.ts · ai/vision.ts · identity/shortlist.ts",
               "db/residue.ts — Path C groups",
               "photo/ route · store · retention"),
              L_WORKER, chip="no caller / no store")
    component(LX + 342, 614, 198, 70, "Remaining",
              ("services/*photo* (8E)", "pathb.ts → residue (H3)",
               "PhotoStore binding (O5)"),
              planned="8E · H3", icon=False)

    # Worker-internal edges (real imports only)
    edge(f"M{LX + CW} 140 H{RX}", "fetch", (LX + CW + RX) / 2, 105)
    edge(f"M{RX + 60} 170 L{LX + 190} 196", None)
    edge(f"M{RX + 128} 170 V196", None)
    edge(f"M{LX} 156 H{LX - 8} V359 H{LX}", "cron", LX - 4, 236, rot=True)
    edge(f"M{LX + 128} 270 V300", None)
    edge(f"M{RX + 128} 270 V300", None)
    edge(f"M{LX + 60} 418 V446", None)
    edge(f"M{LX + 195} 418 V446", None)
    edge(f"M{LX + CW} 400 L{RX} 470", None)
    # Path A on write: AddBook -> identity (already merchant -> engine)

    # ------------------------------------------------------------ Postgres
    package(940, 72, 540, 628, "Supabase Postgres", L_DB,
            "«supabase/migrations» · Free 500 MB")
    risk(1164, 83, 5)
    PL, PR_, PW = 954, 1240, 230
    component(PL, 110, PW, 92, "Marketplace (P3 parity)",
              ("stores · books (= listings)", "sales · reviews",
               "upsert key (store_id, isbn) frozen"), L_DB)
    risk(PL + PW - 34, 124, 2)
    component(PR_, 110, PW, 92, "Reference snapshot",
              ("ref_works · ref_editions", "ref_authors · ref_author_aliases",
               "isbn_index · snapshot_id per row"), L_DB)
    component(PL, 240, PW, 132, "Stored truth",
              ("listing_facets", "evidence (+ negative lineage)",
               "assertions (constraints)", "identity_events (receipts)",
               "tasks · model_versions", "creations, creation_members"),
              GREEN, chip="130800 not live")
    component(PR_, 240, PW, 132, "Derived, rebuildable",
              ("listing_links: listing → edition", "  → work, or → local work",
               "local_works (residue groups)",
               "works projection (display)",
               "rollups computed at read time"), VIOLET)
    component(PL, 404, PW, 94, "AI platform",
              ("ai_runs (parent_run_id, full I/O)", "prompts · review_aspects",
               "books.embedding vector(1024)"), L_DB, chip="130700 F2 not live")
    component(PR_, 404, PW, 94, "In-DB comparison",
              ("pathb_bands · pathb_title_band", "= scripts/catalogue/",
               "  pathb_compare.sql, verbatim"), L_DB, chip="130600 not live")
    risk(PR_ + PW - 34, 418, 4)
    # DB-internal relationships
    edge(f"M{PL + PW} 306 H{PR_}", "derive", (PL + PW + PR_) / 2, 298, kind="flow")
    edge(f"M{PR_ + 115} 202 V240", "ref ids", PR_ + 150, 225, kind="flow")
    edge(f"M{PR_} 258 L{PL + PW} 186", None, kind="flow")
    mid = (PL + PW + PR_) / 2
    for i, w in enumerate(("links", "listings;", "reviews", "roll up")):
        t(mid, 210 + i * 12, w, 10, TEAL, anchor="middle")
    edge(f"M{PR_} 430 L{PL + PW} 352", None, kind="flow")
    for i, w in enumerate(("bands →", "evidence")):
        t(mid, 400 + i * 12, w, 10, TEAL, anchor="middle")
    # live status
    add(f'<rect x="{PL}" y="518" width="{PR_ + PW - PL}" height="166" rx="5" fill="{BOX}" '
        f'stroke="{RED}" stroke-opacity="0.7"/>')
    t(PL + 10, 538, f"Live database, verified {LIVE_DB_VERIFIED_DATE} (read-only)", 12, TEXT, "bold")
    for i, line in enumerate((
        "Applied: base 3 + P4 130000–130500; reference slice loaded",
        "  (4,993 works · 20,000 editions · 5,070 authors · 13,940 ISBNs)",
        "Not applied: 130600 (Path B functions + model row) · 130700 (F2)",
        "  · 130800 (creations) — apply in that order (DEPLOY.md, WP-L2)",
        "Empty: stores/books/sales/reviews · ref_works.embedding ·",
        "  ref_authors.pinyin_key (L1 kit #88 fills it; owner runs L2)",
        "History table shows 3 rows: P4 files went in via the SQL editor",
    )):
        t(PL + 10, 556 + i * 18, line, 11, SUB)

    # Worker -> DB
    edge(f"M{LX + 540} 571 H940", "SQL · Hyperdrive", 918, 565, anchor="end")

    # Browser -> Worker
    edge(f"M296 621 H318 V140 H{LX}", "Connect RPC /bookstore.v1.*", 322, 380,
         rot=True)

    # ------------------------------------------------------------ External
    package(340, 724, 570, 256, "External services", L_EXT, "«transient / metered»")
    component(354, 762, 268, 62, "Open Library API",
              ("≤3 req/s identified UA · memoised", "transient lookup; dumps persist"),
              L_EXT)
    component(632, 762, 264, 62, "Google Books API",
              ("prefill fallback #3, attributed", "never stored (Terms §5(e))"),
              L_EXT)
    component(354, 834, 268, 62, "Workers AI (binding AI)",
              ("bge-m3 1024-d · 1,075 neurons/M", "llama-3.2-11b-vision (ai/vision.ts)"),
              L_EXT)
    component(632, 834, 264, 62, "TypeSafe Jev ≥1.14",
              ("client ai/jev.ts (#85) · prepaid (O1)", "secret TYPESAFE_API_KEY (O2)"),
              planned="8D/8E")
    for i, line in enumerate(("Open Library / Google: Path A",
                              "fallback + LookupBookByISBN.",
                              "Jev / vision: ai/ clients built, no",
                              "caller until 8E; shortlist-capped ①.")):
        t(354, 916 + i * 14, line, 10.5, DIM, italic=True)
    edge(f"M{LX + 195} 522 V535 H330 V793 H354", "HTTPS", 334, 700, rot=True)
    edge(f"M{LX + 150} 684 V706 H924 V865 H896", None, kind="plan")

    # ------------------------------------------------------------ Offline
    package(940, 724, 540, 256, "Offline pipeline · owner's VM", L_OFF,
            "«scripts/catalogue · seed · enzh»")
    component(954, 834, 230, 62, "Catalogue build",
              ("OL dumps → DuckDB → Parquet", "slice + manifest (checksums)"), L_OFF)
    component(1240, 762, 230, 62, "Benchmarks + fit",
              ("B-mask/open/pairs/enzh · EM fit", "pathb.py · photo/score.py (B-photo)"),
              L_OFF)
    component(954, 762, 230, 62, "Seed + harvest",
              ("load_slice.py · live-apply/ (owner-run)", "Wikidata aliases · pinyin keys"), L_OFF)
    component(1240, 834, 230, 62, "Embedding run",
              ("embed_works.py, REST, bge-m3", "4,993 works · 618 neurons"), L_OFF)
    edge("M1150 834 L1260 824", None, kind="flow")
    edge("M1184 868 H1240", None, kind="flow")
    edge("M1069 834 V824", None, kind="flow")
    for i, line in enumerate(("Same SQL in fit and serve: pathb_compare.sql",
                              "is installed verbatim as the In-DB comparison",
                              "(risk ④). Model row + thresholds travel in",
                              "migration 130600, never by hand.")):
        t(954, 916 + i * 14, line, 10.5, DIM, italic=True)
    edge("M1040 762 V700", "owner-run load", 1040, 712,
         kind="flow")
    edge("M1355 762 V700", "model + SQL (130600)", 1355, 712, kind="flow")
    edge(f"M1355 896 V990 H600 V896", "bge-m3 REST (offline embedding run)", 860, 994, kind="flow")

    # ------------------------------------------------------------ Legend + risks
    add(f'<rect x="20" y="724" width="290" height="256" rx="6" fill="{PKG}" '
        f'stroke="{PKG_EDGE}"/>')
    t(32, 744, "Risk constraints (where they bind)", 12, TEXT, "bold")
    risks = [
        ("10 ms CPU · 50 subrequests · 1 s", "startup: heavy work goes offline/SQL"),
        ("Identity never keyed on ISBN;", "AddBook upsert key stays frozen"),
        ("Propose-only: no auto-link path;", "Worker throws if upper ≠ NULL"),
        ("One comparison SQL for fit and", "serve — never fork it"),
        ("500 MB: halfvec, ai_runs retention,", "embed works not editions"),
        ("opencc dictionaries: keep lazy", "(startup, not bundle size)"),
    ]
    for i, (a, b) in enumerate(risks):
        y = 768 + i * 31
        risk(42, y, i + 1)
        t(58, y - 1, a, 10.6, SUB)
        t(58, y + 12, b, 10.6, DIM)
    # Arrow legend in header strip
    lg = [("call / RPC", "call"), ("data flow · derive", "flow"), ("planned", "plan")]
    x = 1080
    for label, kind in lg:
        edge(f"M{x} 28 H{x + 26}", kind=kind)
        t(x + 32, 32, label, 11, SUB)
        x += 52 + int(6.2 * len(label))
    add("</svg>")
    return "\n".join(out) + "\n"


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument("--out", default=str(Path(__file__).resolve().parents[2]
                                         / "docs" / "p4-architecture.svg"))
    a = ap.parse_args()
    Path(a.out).write_text(build(), encoding="utf-8")
    print(f"wrote {a.out}")


if __name__ == "__main__":
    main()

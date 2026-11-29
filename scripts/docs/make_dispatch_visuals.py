"""Render the P4 Act 1 dispatch board (SVG) and dispatch sequence (GIF).

ONE data model, TWO renderers: the SVG (`docs/p4-dispatch-board.svg`)
and the GIF (`docs/p4-dispatch-sequence.gif`) are drawn from the same
WORK_PACKAGES / OWNER_INPUTS / WAVES tables below, so they cannot
disagree with each other. When a work package changes state, edit the
tables (and plan §16) and re-run this script. Nothing here is
measured; every label restates plan §16 (status as of STATUS_DATE).

Usage:
    python scripts/docs/make_dispatch_visuals.py [--out-dir docs]

The SVG needs only the standard library. The GIF needs Pillow
(`pip install pillow`); without it the script writes the SVG and says
the GIF was skipped.
"""

from __future__ import annotations

import argparse
import os
import sys
from dataclasses import dataclass
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from visual_style import (AMBER, AMBER_BG, ARROW, BG, BLUE, BOX, DIM, DIM_BOX,  # noqa: E402
                          EDGE, GREEN, GREEN_BG, GREY, PANEL, STATUS_DATE, SUB,
                          TEXT, escape, marker, svg_open)

W, H = 1280, 864
CARD, DIM_TEXT = PANEL, DIM


@dataclass(frozen=True)
class WP:
    wid: str
    title: str
    lines: tuple[str, str]
    state: str  # "done" | "now" | "part" | "gated" | "after" | "last"
    badge: str
    x: int
    y: int


BOX_W, BOX_H = 244, 86

DONE = [
    ("PR 1", "#62 · #74", "catalogue + benchmarks"),
    ("PR 2", "#63", "schema + AI platform"),
    ("PR 3", "#67", "seed + Path A + page"),
    ("PR 4", "#75", "Path B offline"),
    ("PR 5", "#78", "Path B online + band"),
    ("PR 6", "#79", "work pages complete"),
    ("PR 7", "#80", "EN/ZH stratum"),
    ("Wave 1", "#81–#91", "H1 S1½ 8A 8C 9A 8B L1 + fixes"),
    ("Waves 2–3", "#92–#104", "H2–H5 · dec. 40 · 11 + 38 · 42 + 41"),
]

LANES = [
    # (title, y, height)
    ("PR 8 · photo flows (Step 9)", 70, 232),
    ("PR 9 · closeout (Step 10)", 312, 124),
    ("Live-apply kit + B-shelf (carried from PRs 5–7)", 446, 124),
    ("Follow-ups done · and the real-world band trial", 580, 114),
]

COLS = (224, 482, 740)

WORK_PACKAGES = [
    WP("8A", "Pre-register + scorer",
       ("rules, IoU, keep/replace margin", "numbers proposed: owner answers"),
       "done", "DONE #84", COLS[0], 98),
    WP("8B", "Photo capture pipeline",
       ("EXIF strip · upload route (503)", "retention switch · not mounted"),
       "done", "DONE #87", COLS[2], 98),
    WP("8C", "Jev + vision clients",
       ("mock transport · shortlist cap", "flow (b) picker · no caller yet"),
       "done", "DONE #85", COLS[1], 98),
    WP("8D", "B-photo benchmark",
       ("Jev vs Workers AI, first attempt", "+ owner answers to 8A's questions"),
       "gated", "NEEDS O1 O3", 353, 206),
    WP("8E", "Flows wired, flagged",
       ("kept flows · UBN + printing facets", "iOS Safari check · live: O2 O4 O5"),
       "after", "AFTER 8D", COLS[2], 206),
    WP("9A", "Path C residue",
       ("group-level veto checks", "wired by H3 (#94)"),
       "done", "DONE #86", COLS[0], 340),
    WP("9B", "Snapshot-refresh drill",
       ("newer OL dump → re-derive all", "gate: zero assertions lost"),
       "gated", "NEEDS O7", COLS[1], 340),
    WP("9C", "Closeout docs",
       ("DEPLOY Act 1 · README UML + GIF", "measured neurons / Jev spend"),
       "last", "LAST", COLS[2], 340),
    WP("L1", "Live-apply kit",
       ("pinyin backfill · ref vectors", "RUNBOOK S0–S8 · verify_live.sql"),
       "done", "DONE #88", COLS[0], 474),
    WP("L2", "Owner runs the kit",
       ("130600 → 130700 → 130800", "backfills · seed · flags · gates"),
       "gated", "NEEDS O8", COLS[1], 474),
    WP("S1", "B-shelf",
       ("absent-answer accounting: #83", "the run itself waits on O6"),
       "part", "RUN NEEDS O6", COLS[2], 474),
    WP("H1", "Hygiene, waves 1–3",
       ("H1 #82 · H2 #93 · H3 #94", "H4 #97 · H5 #96 · gate 30/30"),
       "done", "DONE", COLS[0], 604),
    WP("D40", "Decision 40 → latest-wins",
       ("decision 40: #98 · #102 · #103", "latest-wins (42 + 41): #104"),
       "done", "DONE", COLS[1], 604),
    WP("J1", "Jev-sorted band trial",
       ("real shelf band · owner blind", "LangSmith mirror · pre-reg first"),
       "gated", "NEEDS L2 O6 O9", COLS[2], 604),
]

EDGES = [("8A", "8D"), ("8C", "8D"), ("8B", "8E"), ("8C", "8E"),
         ("8D", "8E"), ("9A", "9B"), ("9B", "9C"), ("L1", "L2"),
         ("L2", "J1")]

OWNER_INPUTS = [
    ("O1", "TypeSafe prepaid top-up", "8D"),
    ("O2", "TYPESAFE_API_KEY secret", "8E live"),
    ("O3", "B-photo set (~200)", "8D"),
    ("O4", "Photo-retention call", "8E live"),
    ("O5", "Photo bucket (new)", "8E live"),
    ("O6", "B-shelf data (~150)", "S1 run"),
    ("O7", "Newer OL dump + VM", "9B"),
    ("O8", "Run the live-apply kit", "L2"),
    ("O9", "LangSmith + local keys", "J1"),
]

DECISIONS = (
    "Owner decisions open (plan §16.6): 8A pre-reg numbers (8D) · re-embed timing (L2) · "
    "J1 pre-reg · 8C reserve · NFKC · 9A rules · HEIC · decision 6 · round 3 · 分册"
)
DECISIONS_NOTE = ("8D waits on the 8A answers and L2 on the re-embed answer; the rest block "
                  "no READY package. Agent work now: J1's pre-registration.")

# GIF frames: (caption, highlighted ids). "DONE" = merged column,
# "O:<ids>" = owner-input rows lit, "LANES" = everything.
WAVES = [
    ("Today: PRs 1–7, waves 1–3, #98–#104 and the main merge are in main.",
     {"DONE", "8A", "8B", "8C", "9A", "L1", "H1", "S1", "D40"}),
    ("Now: the owner runs L2 (O8); S0 re-checked clean on 2026-11-29.",
     {"L2", "O:O8"}),
    ("Then J1: the owner lists the shelf books, works the band blind; Jev ranks.",
     {"J1", "O:O6", "O:O9"}),
    ("Owner sends O1 + O3 and answers 8A's questions: 8D runs the benchmark.",
     {"8D", "O:O1", "O:O3"}),
    ("Verdict → 8E wires only the kept flows (iOS Safari first); live needs O2 O4 O5.",
     {"8E", "O:O2", "O:O4", "O:O5"}),
    ("O6 → B-shelf run (S1). O7 → refresh drill (9B), zero assertions lost.",
     {"S1", "9B", "O:O6", "O:O7"}),
    ("9C closes Act 1 with measured numbers; owner merges, as always.",
     {"9C", "DONE"}),
]

BADGE_STYLE = {
    "done": (GREEN, GREEN_BG),
    "now": (BLUE, "#0d2240"),
    "part": (AMBER, AMBER_BG),  # first half merged, the rest owner-gated
    "gated": (AMBER, AMBER_BG),
    "after": (GREY, "#22272e"),
    "last": (GREY, "#22272e"),
}

DONE_X, DONE_W, DONE_Y0, DONE_H, DONE_GAP = 16, 180, 98, 58, 8
OI_X, OI_W = 1014, 250
OI_Y0, OI_ROW = 120, 49


def wp_by_id() -> dict[str, WP]:
    return {w.wid: w for w in WORK_PACKAGES}


def edge_points(a: WP, b: WP) -> tuple[float, float, float, float]:
    """Arrow from a to b: side-to-side when on one row, else bottom→top."""
    if abs(a.y - b.y) < 5:
        return a.x + BOX_W, a.y + BOX_H / 2, b.x, b.y + BOX_H / 2
    ax = a.x + BOX_W / 2
    bx = min(max(ax, b.x + 24), b.x + BOX_W - 24)
    return ax, a.y + BOX_H, bx, b.y


# --------------------------------------------------------------- SVG

def svg() -> str:
    out: list[str] = []
    add = out.append
    add(svg_open(W, H, "P4 Act 1 dispatch board",
                 f"Status {STATUS_DATE}: PRs 1-7, waves 1-3 and #81-#119 merged; main is the single Worker stack; remaining "
                 "work packages for PR 8 (photo flows), PR 9 (closeout), the live "
                 "apply and the follow-ups, with the owner inputs each one "
                 "waits on. Source: plan section 16."))
    add("<defs>" + marker("arr", ARROW) + "</defs>")
    add(f'<rect width="{W}" height="{H}" fill="{BG}"/>')
    add(f'<text x="16" y="38" font-size="21" font-weight="bold" fill="{TEXT}">'
        'P4 Act 1 — remaining work, dispatch board</text>')
    add(f'<text x="16" y="58" font-size="12.5" fill="{SUB}">Status {STATUS_DATE} · '
        'branch main @ d42d6f6 · source of truth: '
        'docs/P4-BOOKS-FINAL-PLAN.md §16</text>')

    # Done column
    add(f'<text x="{DONE_X}" y="88" font-size="12" font-weight="bold" '
        f'fill="{GREEN}">MERGED</text>')
    for i, (pr, num, what) in enumerate(DONE):
        y = DONE_Y0 + i * (DONE_H + DONE_GAP)
        add(f'<rect x="{DONE_X}" y="{y}" width="{DONE_W}" height="{DONE_H}" '
            f'rx="8" fill="{GREEN_BG}" stroke="{GREEN}"/>')
        add(f'<text x="{DONE_X + 12}" y="{y + 23}" font-size="14" '
            f'font-weight="bold" fill="{TEXT}">{pr} <tspan fill="{GREEN}" '
            f'font-size="12">✓ {escape(num)}</tspan></text>')
        add(f'<text x="{DONE_X + 12}" y="{y + 43}" font-size="11.5" '
            f'fill="{SUB}">{escape(what)}</text>')

    # Lanes
    for title, y, h in LANES:
        add(f'<rect x="210" y="{y}" width="788" height="{h}" rx="12" '
            f'fill="{CARD}" stroke="{EDGE}"/>')
        add(f'<text x="224" y="{y + 19}" font-size="12.5" font-weight="bold" '
            f'fill="{SUB}">{escape(title)}</text>')

    wps = wp_by_id()
    for a, b in EDGES:
        x1, y1, x2, y2 = edge_points(wps[a], wps[b])
        add(f'<line x1="{x1:.0f}" y1="{y1:.0f}" x2="{x2:.0f}" y2="{y2:.0f}" '
            f'stroke="{ARROW}" stroke-width="1.6" marker-end="url(#arr)"/>')

    for w in WORK_PACKAGES:
        fg, bgc = BADGE_STYLE[w.state]
        dash = ' stroke-dasharray="6 4"' if w.state in ("gated", "after", "last") else ""
        add(f'<rect x="{w.x}" y="{w.y}" width="{BOX_W}" height="{BOX_H}" rx="8" '
            f'fill="{BOX}" stroke="{fg}" stroke-width="1.6"{dash}/>')
        add(f'<text x="{w.x + 12}" y="{w.y + 24}" font-size="13.5" '
            f'font-weight="bold" fill="{TEXT}">WP-{w.wid}</text>')
        bw = 9 + 6.6 * len(w.badge)
        add(f'<rect x="{w.x + BOX_W - bw - 8}" y="{w.y + 9}" width="{bw:.0f}" '
            f'height="19" rx="9.5" fill="{bgc}" stroke="{fg}"/>')
        add(f'<text x="{w.x + BOX_W - 8 - bw / 2:.0f}" y="{w.y + 22.5}" '
            f'font-size="10" font-weight="bold" fill="{fg}" '
            f'text-anchor="middle">{escape(w.badge)}</text>')
        add(f'<text x="{w.x + 12}" y="{w.y + 44}" font-size="12.5" '
            f'fill="{TEXT}">{escape(w.title)}</text>')
        for j, line in enumerate(w.lines):
            add(f'<text x="{w.x + 12}" y="{w.y + 62 + j * 15}" font-size="11" '
                f'fill="{SUB}">{escape(line)}</text>')

    # Owner inputs
    add(f'<rect x="{OI_X}" y="70" width="{OI_W}" height="500" rx="12" '
        f'fill="{CARD}" stroke="{AMBER}"/>')
    add(f'<text x="{OI_X + 14}" y="92" font-size="12.5" font-weight="bold" '
        f'fill="{AMBER}">OWNER INPUTS (only the owner)</text>')
    add(f'<text x="{OI_X + 14}" y="109" font-size="10.5" fill="{SUB}">'
        'PR 8\'s four = O1–O4 · O5–O9 also open</text>')
    for i, (oid, what, unblocks) in enumerate(OWNER_INPUTS):
        y = OI_Y0 + i * OI_ROW
        add(f'<rect x="{OI_X + 12}" y="{y}" width="{OI_W - 24}" height="{OI_ROW - 8}" '
            f'rx="7" fill="{AMBER_BG}" stroke="{AMBER}" stroke-opacity="0.6"/>')
        add(f'<text x="{OI_X + 24}" y="{y + 19}" font-size="12.5" '
            f'font-weight="bold" fill="{AMBER}">{oid}<tspan fill="{TEXT}" '
            f'font-weight="normal"> {escape(what)}</tspan></text>')
        add(f'<text x="{OI_X + 24}" y="{y + 36}" font-size="11" fill="{SUB}">'
            f'unblocks → {escape(unblocks)}</text>')

    # Decisions strip + legend
    add(f'<rect x="16" y="708" width="{W - 32}" height="58" rx="10" '
        f'fill="{CARD}" stroke="{EDGE}"/>')
    add(f'<text x="30" y="732" font-size="12" fill="{TEXT}">{escape(DECISIONS)}</text>')
    add(f'<text x="30" y="753" font-size="11" fill="{SUB}">'
        f'{escape(DECISIONS_NOTE)}</text>')
    legend = [(GREEN, "solid", "DONE — merged"),
              (BLUE, "solid", "READY — agent can start"),
              (AMBER, "dash", "NEEDS Oₙ — owner input"),
              (GREY, "dash", "AFTER / LAST — other packages"),
              (ARROW, "arrow", "depends on")]
    x = 16
    for col, kind, label in legend:
        if kind == "arrow":
            add(f'<line x1="{x}" y1="796" x2="{x + 28}" y2="796" stroke="{col}" '
                'stroke-width="1.6" marker-end="url(#arr)"/>')
        else:
            dash = ' stroke-dasharray="5 3"' if kind == "dash" else ""
            add(f'<rect x="{x}" y="788" width="28" height="16" rx="4" fill="{BOX}" '
                f'stroke="{col}" stroke-width="1.6"{dash}/>')
        add(f'<text x="{x + 36}" y="800" font-size="11.5" fill="{SUB}">'
            f'{escape(label)}</text>')
        x += 56 + int(7.0 * len(label))
    add(f'<text x="16" y="836" font-size="11" fill="{DIM_TEXT}">Generated by '
        'scripts/docs/make_dispatch_visuals.py from the same tables as '
        'docs/p4-dispatch-sequence.gif — edit the tables, not this file.</text>')
    add('</svg>')
    return "\n".join(out) + "\n"


# --------------------------------------------------------------- GIF

def _font_paths(bold: bool) -> list[str]:
    env = os.environ.get("DISPATCH_FONT")
    cands = [env] if env else []
    cands += [
        "/System/Library/Fonts/Supplemental/Arial Unicode.ttf",
        "/Library/Fonts/Arial Unicode.ttf",
        "/usr/share/fonts/truetype/noto/NotoSansCJK-Bold.ttc" if bold
        else "/usr/share/fonts/truetype/noto/NotoSansCJK-Regular.ttc",
        "/usr/share/fonts/opentype/noto/NotoSansCJK-Bold.ttc" if bold
        else "/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc",
        "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf" if bold
        else "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf",
    ]
    return [c for c in cands if c]


def _font(size: float, bold: bool = False):
    from PIL import ImageFont
    for p in _font_paths(bold):
        if Path(p).exists():
            return ImageFont.truetype(p, int(round(size)))
    return ImageFont.load_default()


def _rgb(h: str) -> tuple[int, int, int]:
    h = h.lstrip("#")
    return tuple(int(h[i:i + 2], 16) for i in (0, 2, 4))  # type: ignore[return-value]


def _arrow(d, x1, y1, x2, y2, col):
    import math
    d.line([(x1, y1), (x2, y2)], fill=col, width=2)
    ang = math.atan2(y2 - y1, x2 - x1)
    s = 9
    p1 = (x2 - s * math.cos(ang - 0.45), y2 - s * math.sin(ang - 0.45))
    p2 = (x2 - s * math.cos(ang + 0.45), y2 - s * math.sin(ang + 0.45))
    d.polygon([(x2, y2), p1, p2], fill=col)


def _frame(step: int, caption: str, lit: set[str]):
    from PIL import Image, ImageDraw
    img = Image.new("RGB", (W, H), _rgb(BG))
    d = ImageDraw.Draw(img)
    f_title, f_b, f_t, f_s, f_badge = (_font(21, True), _font(13.5, True),
                                       _font(12.5), _font(11), _font(10, True))
    d.text((16, 18), "P4 Act 1 — remaining work, dispatch sequence",
           font=f_title, fill=_rgb(TEXT))
    d.text((16, 46), f"Status {STATUS_DATE} · main @ d42d6f6 · source of truth: "
           "docs/P4-BOOKS-FINAL-PLAN.md §16", font=f_s, fill=_rgb(SUB))

    done_lit = "DONE" in lit
    d.text((DONE_X, 76), "MERGED", font=_font(12, True),
           fill=_rgb(GREEN if done_lit else DIM_TEXT))
    for i, (pr, num, what) in enumerate(DONE):
        y = DONE_Y0 + i * (DONE_H + DONE_GAP)
        d.rounded_rectangle([DONE_X, y, DONE_X + DONE_W, y + DONE_H], 8,
                            fill=_rgb(GREEN_BG if done_lit else DIM_BOX),
                            outline=_rgb(GREEN if done_lit else EDGE))
        d.text((DONE_X + 12, y + 9), f"{pr}  ✓ {num}", font=_font(14, True),
               fill=_rgb(TEXT if done_lit else DIM_TEXT))
        d.text((DONE_X + 12, y + 33), what, font=f_s,
               fill=_rgb(SUB if done_lit else DIM_TEXT))

    for title, y, h in LANES:
        d.rounded_rectangle([210, y, 998, y + h], 12, fill=_rgb(CARD),
                            outline=_rgb(EDGE))
        d.text((224, y + 7), title, font=_font(12.5, True), fill=_rgb(SUB))

    wps = wp_by_id()
    for a, b in EDGES:
        x1, y1, x2, y2 = edge_points(wps[a], wps[b])
        on = a in lit or b in lit
        _arrow(d, x1, y1, x2, y2, _rgb(ARROW if on else EDGE))

    for w in WORK_PACKAGES:
        on = w.wid in lit
        fg, bgc = BADGE_STYLE[w.state]
        d.rounded_rectangle([w.x, w.y, w.x + BOX_W, w.y + BOX_H], 8,
                            fill=_rgb(BOX if on else DIM_BOX),
                            outline=_rgb(fg if on else EDGE), width=3 if on else 1)
        d.text((w.x + 12, w.y + 10), f"WP-{w.wid}", font=f_b,
               fill=_rgb(TEXT if on else DIM_TEXT))
        bw = int(9 + 6.6 * len(w.badge))
        bx = w.x + BOX_W - bw - 8
        d.rounded_rectangle([bx, w.y + 9, bx + bw, w.y + 28], 9,
                            fill=_rgb(bgc if on else DIM_BOX),
                            outline=_rgb(fg if on else EDGE))
        d.text((bx + bw / 2, w.y + 18.5), w.badge, font=f_badge,
               fill=_rgb(fg if on else DIM_TEXT), anchor="mm")
        d.text((w.x + 12, w.y + 32), w.title, font=f_t,
               fill=_rgb(TEXT if on else DIM_TEXT))
        for j, line in enumerate(w.lines):
            d.text((w.x + 12, w.y + 52 + j * 15), line, font=f_s,
                   fill=_rgb(SUB if on else DIM_TEXT))

    d.rounded_rectangle([OI_X, 70, OI_X + OI_W, 570], 12, fill=_rgb(CARD),
                        outline=_rgb(AMBER))
    d.text((OI_X + 14, 80), "OWNER INPUTS (only the owner)",
           font=_font(12.5, True), fill=_rgb(AMBER))
    d.text((OI_X + 14, 98), "PR 8's four = O1–O4 · O5–O9 also open",
           font=_font(10.5), fill=_rgb(SUB))
    for i, (oid, what, unblocks) in enumerate(OWNER_INPUTS):
        on = f"O:{oid}" in lit
        y = OI_Y0 + i * OI_ROW
        d.rounded_rectangle([OI_X + 12, y, OI_X + OI_W - 12, y + OI_ROW - 8], 7,
                            fill=_rgb(AMBER_BG if on else DIM_BOX),
                            outline=_rgb(AMBER if on else EDGE), width=3 if on else 1)
        d.text((OI_X + 24, y + 7), f"{oid}  {what}", font=_font(12.5, on),
               fill=_rgb(TEXT if on else SUB))
        d.text((OI_X + 24, y + 25), f"unblocks → {unblocks}", font=f_s,
               fill=_rgb(SUB if on else DIM_TEXT))

    d.rounded_rectangle([16, 708, W - 16, 766], 10, fill=_rgb(CARD),
                        outline=_rgb(EDGE))
    d.text((30, 720), DECISIONS, font=_font(12), fill=_rgb(TEXT))
    d.text((30, 742), DECISIONS_NOTE, font=f_s, fill=_rgb(SUB))

    # Caption bar
    d.rounded_rectangle([16, 780, W - 16, 846], 10, fill=_rgb("#0d2240"),
                        outline=_rgb(BLUE))
    d.text((30, 792), f"Step {step}/{len(WAVES)}", font=_font(12, True),
           fill=_rgb(BLUE))
    d.text((30, 812), caption, font=_font(15, True), fill=_rgb(TEXT))
    for i in range(len(WAVES)):
        cx = W - 40 - (len(WAVES) - 1 - i) * 18
        d.ellipse([cx - 5, 793, cx + 5, 803],
                  fill=_rgb(BLUE if i < step else EDGE))
    d.text((W - 16, 858), "Rendered from plan §16 tables — a planning "
           "animation, not a screen capture.", font=_font(10),
           fill=_rgb(DIM_TEXT), anchor="rs")
    return img


def gif(path: Path) -> bool:
    try:
        from PIL import Image  # noqa: F401
    except ImportError:
        return False
    frames = [_frame(i + 1, cap, lit) for i, (cap, lit) in enumerate(WAVES)]
    pal = [f.convert("P", palette=1, colors=64) for f in frames]  # 1 = ADAPTIVE
    durations = [2600] * (len(pal) - 1) + [4200]
    pal[0].save(path, save_all=True, append_images=pal[1:], duration=durations,
                loop=0, optimize=True, disposal=1)
    return True


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument("--out-dir", default=str(Path(__file__).resolve().parents[2] / "docs"))
    args = ap.parse_args()
    out = Path(args.out_dir)
    out.mkdir(parents=True, exist_ok=True)
    (out / "p4-dispatch-board.svg").write_text(svg(), encoding="utf-8")
    print(f"wrote {out / 'p4-dispatch-board.svg'}")
    g = out / "p4-dispatch-sequence.gif"
    if gif(g):
        print(f"wrote {g} ({g.stat().st_size // 1024} KiB)")
    else:
        print("Pillow not installed: GIF skipped (pip install pillow)")


if __name__ == "__main__":
    main()

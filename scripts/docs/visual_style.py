"""Shared style for the plan visuals in docs/ — ONE palette, and every
date the visuals print lives here too.

Imported by make_dispatch_visuals.py (board SVG + sequence GIF) and
make_architecture_svg.py (UML component view). The colours match the
dark-card style already used by scripts/pathb-online/gifs/*.svg, so a
reader sees one visual language across the repo. Change a colour or a
date here, never in a generator. There are two dates on purpose:
STATUS_DATE (the branch state the visuals are rendered against) and
LIVE_DB_VERIFIED_DATE (when plan §16.1's live-database rows were last
queried) — re-rendering moves the first, never the second.
"""

from __future__ import annotations

from xml.sax.saxutils import escape

__all__ = [
    "STATUS_DATE", "LIVE_DB_VERIFIED_DATE", "FONT_FAMILY", "escape", "svg_open", "marker",
    "BG", "PANEL", "EDGE", "BOX", "TEXT", "SUB", "DIM", "DIM_BOX",
    "GREEN", "GREEN_BG", "BLUE", "TEAL", "AMBER", "AMBER_BG", "RED",
    "RED_BG", "VIOLET", "GREY", "ARROW",
]

# Bump this (and plan §16) together whenever the visuals are re-rendered
# against a new state of the branch.
STATUS_DATE = "2026-11-28"

# Date the live-database rows in plan §16.1 were last queried. Kept apart
# from STATUS_DATE: re-rendering against a new branch head does not
# re-verify the live database. Bump only with a fresh §16.1 query.
LIVE_DB_VERIFIED_DATE = "2026-11-25"

FONT_FAMILY = ("Segoe UI, Helvetica, Arial, 'PingFang SC', "
               "'Noto Sans CJK SC', sans-serif")

BG = "#0f131a"        # canvas
PANEL = "#141922"     # package / lane / panel fill
EDGE = "#3a4356"      # neutral strokes
BOX = "#1d232e"       # component fill
TEXT = "#e8ecf3"
SUB = "#aeb8c8"
DIM = "#6b7588"       # captions, de-emphasised text
DIM_BOX = "#171b22"   # inactive fill (GIF frames)
GREEN = "#3fb950"     # merged / stored truth
GREEN_BG = "#15301d"
BLUE = "#58a6ff"      # call / RPC / start-now
TEAL = "#39c5bb"      # data flow / derive
AMBER = "#d29922"     # planned / owner-gated
AMBER_BG = "#33270d"
RED = "#f85149"       # not live / risk
RED_BG = "#3d1416"
VIOLET = "#a371f7"    # derived
GREY = "#8b949e"      # after / last
ARROW = "#7cc4ff"     # generic dependency arrow


def svg_open(w: int, h: int, title: str, desc: str) -> str:
    """Opening <svg> with accessible title/desc, sized to its viewBox."""
    return (f'<svg xmlns="http://www.w3.org/2000/svg" width="{w}" height="{h}" '
            f'viewBox="0 0 {w} {h}" font-family="{FONT_FAMILY}" role="img" '
            f'aria-labelledby="t d"><title id="t">{escape(title)}</title>'
            f'<desc id="d">{escape(desc)}</desc>')


def marker(mid: str, colour: str, filled: bool = True) -> str:
    """Arrowhead marker; open (UML dependency) when filled=False."""
    if filled:
        path = f'<path d="M 0 0 L 10 5 L 0 10 z" fill="{colour}"/>'
    else:
        path = (f'<path d="M0 0 L10 5 L0 10" fill="none" stroke="{colour}" '
                'stroke-width="1.6"/>')
    return (f'<marker id="{mid}" viewBox="0 0 10 10" refX="9" refY="5" '
            'markerWidth="7" markerHeight="7" orient="auto-start-reverse">'
            f'{path}</marker>')

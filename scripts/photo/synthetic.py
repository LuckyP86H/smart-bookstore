"""A made-up shelf for rehearsing the B-photo benchmark (WP-8D).

Draws copyright pages for books that do not exist and writes the capture
file and the shortlists a real run would have, so `run`, `verify` and
`report` can be tried end to end. The folder carries a REHEARSAL marker:
the report says so at the top and never goes to research/b-photo.

These pages are clean type on white. What a model scores on them says
nothing about how it reads a real page.
"""

from __future__ import annotations

import csv
import random
from datetime import date
from pathlib import Path

MARKER = "REHEARSAL"
FONTS = {
    "en": ["/usr/share/fonts/truetype/dejavu/DejaVuSerif.ttf", "/Library/Fonts/Times New Roman.ttf",
           "/System/Library/Fonts/Supplemental/Times New Roman.ttf"],
    "zh": ["/usr/share/fonts/truetype/wqy/wqy-microhei.ttc", "/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc",
           "/usr/share/fonts/opentype/noto/NotoSerifCJK-Regular.ttc", "/System/Library/Fonts/PingFang.ttc",
           "/System/Library/Fonts/Hiragino Sans GB.ttc", "/System/Library/Fonts/STHeiti Light.ttc"],
}
EN = [("The Lantern Keepers", "Ada Merrow"), ("A Field of Small Clocks", "Tomas Hale"),
      ("Salt and Cedar", "Iris Quill"), ("The Ninth Ferry", "Owen Marsh")]
ZH = [("灯塔守夜人", "沈一舟", "The Night Keeper of the Lighthouse"), ("南山旧事", "陆清和", "Old Tales of South Hill"),
      ("雨巷书店", "顾言", "The Bookshop on Rain Lane"), ("河边的磨坊", "许知远山", "The Mill by the River")]
EN_PUBLISHERS = ["Harrow Press", "Bluegate Books", "Northlight Editions", "Calder Row"]
ZH_PUBLISHERS = ["青石文艺出版社", "江南人民出版社", "白塔出版社", "长河书局"]


def isbn13(rng: random.Random, prefix: str) -> str:
    body = prefix + "".join(str(rng.randrange(10)) for _ in range(12 - len(prefix)))
    return body + str(-sum(int(d) * (1 if i % 2 == 0 else 3) for i, d in enumerate(body)) % 10)


def font(language: str, size: int):
    from PIL import ImageFont
    for path in FONTS[language]:
        if Path(path).exists():
            return ImageFont.truetype(path, size)
    return None


def draw(lines: list, language: str, path: Path, condition: str) -> None:
    from PIL import Image, ImageDraw, ImageEnhance
    page = Image.new("RGB", (900, 1200), (250, 247, 240))
    pen = ImageDraw.Draw(page)
    for i, line in enumerate(lines):
        pen.text((90, 160 + 62 * i), line, fill=(30, 28, 26), font=font(language, 28))
    if condition == "sideways":
        page = page.rotate(90, expand=True)
    elif condition == "low_light":
        page = ImageEnhance.Contrast(ImageEnhance.Brightness(page).enhance(0.35)).enhance(0.7)
    page.save(path, "JPEG", quality=90)


def make(folder: Path, books: int = 12, seed: int = 8) -> tuple:
    """Writes capture.csv, photos/ and the marker. Returns (shortlist entries
    by case, catalogue rows) in the shape the driver gives for a real run."""
    from capture_to_cases import COLUMNS
    rng = random.Random(seed)
    (folder / "photos").mkdir(parents=True, exist_ok=True)
    (folder / MARKER).write_text("Generated pages. Nothing scored here is a result.\n", encoding="utf-8")
    rows, entries, catalogue, edition_id = [], {}, [], 0
    for b in range(books):
        language = "zh" if b % 2 and font("zh", 12) else "en"
        source = (ZH if language == "zh" else EN)[(b // 2) % 4]
        title, author = source[0], source[1]
        work_id, work_key = b + 1, f"/works/SYN{b + 1}W"
        editions = []
        for n, publisher in enumerate(rng.sample(ZH_PUBLISHERS if language == "zh" else EN_PUBLISHERS, 4)):
            edition_id += 1
            # The third edition of each work comes from before ISBNs.
            isbn = None if n == 2 else isbn13(rng, "9787" if language == "zh" else "9780")
            year = 1978 if n == 2 else 1990 + 3 * n + b
            editions.append({
                "editionId": str(edition_id), "workId": str(work_id), "editionTitle": title,
                "workTitle": source[2] if language == "zh" else title, "authorDisplay": None, "isbn13": isbn,
                "publisher": publisher, "publishYear": year, "pageCount": 180 + 7 * edition_id, "language": None,
                "unifiedBookNumber": None, "score": 9 - n})
            catalogue.append([str(edition_id), f"/books/SYN{edition_id}M", work_key, isbn])
        true = editions[b % 4]
        listed = editions if b % 6 != 5 else [e for e in editions if e is not true]
        printing, number = rng.randrange(1, 9), rng.randrange(1, 4)
        ubn = "10019·2891" if language == "zh" and true["isbn13"] is None else ""
        hyphened = true["isbn13"] and f"{true['isbn13'][:3]}-{true['isbn13'][3:]}"
        if language == "zh":
            statement, line = f"第{number}版", f"{true['publishYear']}年5月第{printing}次印刷"
            lines = [title, f"{author} 著", "", f"出版发行：{true['publisher']}",
                     f"版次：{true['publishYear']}年5月{statement}", f"印次：{line}",
                     *([f"ISBN {hyphened}"] if hyphened else [f"统一书号：{ubn}"]), "定价：28.00元"]
        else:
            statement = ["First edition", "Second edition", "Third edition"][number - 1]
            line = " ".join(str(d) for d in range(10, printing - 1, -1))
            lines = [title, f"Copyright © {true['publishYear']} by {author}", "All rights reserved.", "",
                     f"Published by {true['publisher']}", f"{statement} {true['publishYear']}",
                     *([f"ISBN {hyphened}"] if hyphened else []), "Printed in the United Kingdom", line]
        condition = ["clean", "clean", "sideways", "low_light"][(b // 2) % 4]
        case_id = f"SYN-{b + 1:03d}"
        draw(lines, language, folder / "photos" / f"{case_id}.jpg", condition)
        rows.append({**dict.fromkeys(COLUMNS, ""), "case_id": case_id, "title": title, "authors": author,
                     "publish_year": true["publishYear"], "publishers": true["publisher"],
                     "languages": "chi" if language == "zh" else "eng", "isbn13_printed": hyphened or "",
                     "unified_book_number": ubn, "edition_statement": statement, "printing_line": line,
                     "true_edition_key": f"/books/SYN{true['editionId']}M", "true_work_key": work_key,
                     "photo_file": f"photos/{case_id}.jpg", "photo_condition": condition,
                     "captured_at": date.today().isoformat(), "notes": "generated page"})
        entries[case_id] = {"candidates": listed, "raw": len(listed), "db_queries": 0}
    with (folder / "capture.csv").open("w", encoding="utf-8", newline="") as f:
        writer = csv.DictWriter(f, COLUMNS)
        writer.writeheader()
        writer.writerows(rows)
    return entries, catalogue

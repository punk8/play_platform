"""Build the standalone whitepaper from the website's complete content source.

Run with Python 3, reportlab and Pillow. Supplied source documents are untouched.
"""

from io import BytesIO
import json
from pathlib import Path
import re
from xml.sax.saxutils import escape

from PIL import Image
from reportlab.lib.colors import HexColor
from reportlab.lib.styles import ParagraphStyle
from reportlab.lib.utils import ImageReader
from reportlab.platypus import (
    BaseDocTemplate, Flowable, Frame, NextPageTemplate, PageBreak,
    PageTemplate, Paragraph, Spacer,
)


ROOT = Path(__file__).resolve().parents[1]
CONTENT = json.loads((ROOT / "src/content/whitepaper.json").read_text())
OUTPUT = ROOT / "public/whitepaper/playpot-kingdom-whitepaper.pdf"
OUTPUT.parent.mkdir(parents=True, exist_ok=True)
WIDTH, HEIGHT = 595.276, 841.89
MARGIN = 56
TEXT_WIDTH = WIDTH - MARGIN * 2
FOREST, PAPER = HexColor("#10271c"), HexColor("#f6f2e8")
GOLD, MUTED = HexColor("#9d7b3d"), HexColor("#536050")


def markup(text):
    # Standard PDF fonts support the prose; keep formula arrows/hyphens portable.
    text = text.replace("\u2011", "-").replace("\u2212", "-").replace("→", "->")
    escaped = escape(text)
    return re.sub(r"https?://[^\s<]+", lambda m: (
        f'<link href="{m[0]}" color="#526c58">{m[0]}</link>'
    ), escaped).replace("\n", "<br/>")


STYLES = {
    "body": ParagraphStyle("Body", fontName="Helvetica", fontSize=10.7,
                           leading=16.4, textColor=FOREST, spaceAfter=11,
                           allowWidows=0, allowOrphans=0),
    "title": ParagraphStyle("Title", fontName="Times-Roman", fontSize=29,
                            leading=33, textColor=FOREST, spaceAfter=24,
                            keepWithNext=True),
    "eyebrow": ParagraphStyle("Eyebrow", fontName="Helvetica-Bold", fontSize=8.4,
                              leading=12, textColor=GOLD, spaceAfter=15,
                              keepWithNext=True),
    "subhead": ParagraphStyle("Subhead", fontName="Helvetica-Bold", fontSize=9.1,
                              leading=13, textColor=GOLD, spaceBefore=7,
                              spaceAfter=8, keepWithNext=True),
    "contents": ParagraphStyle("Contents", fontName="Times-Roman", fontSize=15,
                               leading=20, textColor=FOREST, spaceAfter=15),
}


class ChapterTitle(Paragraph):
    def __init__(self, section):
        super().__init__(markup(section["title"]), STYLES["title"])
        self.anchor, self.chapter_title = section["id"], section["title"]


class WhitepaperDoc(BaseDocTemplate):
    def afterFlowable(self, flowable):
        if isinstance(flowable, ChapterTitle):
            self.canv.bookmarkPage(flowable.anchor)
            self.canv.addOutlineEntry(flowable.chapter_title, flowable.anchor,
                                     level=0, closed=False)


class CycleDiagram(Flowable):
    def __init__(self):
        super().__init__()
        self.width, self.height = TEXT_WIDTH, 150

    def draw(self):
        c = self.canv
        labels = ["REAL REVENUE", "EXTERNAL ASSETS", "COMMON CAPITAL",
                  "BOUNDED REWARDS", "USEFUL ACTIVITY"]
        x0, step, y = 29, (TEXT_WIDTH - 58) / 4, 115
        c.setStrokeColor(GOLD)
        c.setLineWidth(0.8)
        c.line(x0, y, x0 + step * 4, y)
        for i, label in enumerate(labels):
            x = x0 + i * step
            c.setFillColor(FOREST)
            c.circle(x, y, 16, fill=1, stroke=0)
            c.setFillColor(PAPER)
            c.setFont("Helvetica-Bold", 9)
            c.drawCentredString(x, y - 3, str(i + 1))
            c.setFillColor(FOREST)
            c.setFont("Helvetica-Bold", 6.8)
            c.drawCentredString(x, y - 36, label)
        p = c.beginPath()
        p.moveTo(x0 + step * 4, y - 50)
        p.curveTo(x0 + step * 4, y - 82, x0, y - 82, x0, y - 50)
        c.drawPath(p)
        c.line(x0, y - 50, x0 - 3, y - 56)
        c.line(x0, y - 50, x0 + 3, y - 56)
        c.setFillColor(MUTED)
        c.setFont("Helvetica", 8)
        c.drawCentredString(TEXT_WIDTH / 2, 13,
                           "The cycle closes through further verified revenue.")


def cover(c, _doc):
    art = Image.open(ROOT / "public/playpot/kingdom-journey.webp").convert("RGB")
    encoded = BytesIO()
    art.save(encoded, "JPEG", quality=92)
    c.drawImage(ImageReader(BytesIO(encoded.getvalue())), 0, 0,
                width=WIDTH, height=HEIGHT)
    c.setFillColor(FOREST)
    c.setFillAlpha(0.60)
    c.rect(0, 0, WIDTH, HEIGHT, fill=1, stroke=0)
    c.setFillAlpha(1)
    c.setFillColor(PAPER)
    c.setFont("Helvetica-Bold", 11)
    c.drawString(MARGIN, HEIGHT - 66, "P / PLAYPOT KINGDOM")
    c.setFillColor(HexColor("#d5b878"))
    c.setFont("Helvetica", 9)
    c.drawString(MARGIN, HEIGHT - 128, "WHITEPAPER")

    def text_block(text, top, size, leading, font, color, width=TEXT_WIDTH):
        style = ParagraphStyle("Cover", fontName=font, fontSize=size,
                               leading=leading, textColor=color)
        p = Paragraph(markup(text), style)
        _, height = p.wrap(width, HEIGHT)
        p.drawOn(c, MARGIN, top - height)

    text_block("The wealth of\nthe Kingdom.", HEIGHT - 176, 51, 56,
               "Times-Roman", PAPER)
    text_block(CONTENT["subtitle"], HEIGHT - 320, 16, 24,
               "Times-Roman", HexColor("#e5d3a4"), 385)
    c.setFillColor(FOREST)
    c.setFillAlpha(0.87)
    c.rect(0, 0, WIDTH, 290, fill=1, stroke=0)
    c.setFillAlpha(1)
    text_block(CONTENT["introduction"], 250, 10.7, 17,
               "Helvetica", PAPER)
    c.setFillColor(HexColor("#d5b878"))
    c.setFont("Helvetica", 9)
    c.drawString(MARGIN, 47, "playpot.fun/whitepaper")
    c.linkURL("https://playpot.fun/whitepaper", (MARGIN, 40, 220, 61))


def body_page(c, doc):
    c.setFillColor(PAPER)
    c.rect(0, 0, WIDTH, HEIGHT, fill=1, stroke=0)
    c.setFont("Helvetica-Bold", 8.5)
    c.setFillColor(FOREST)
    c.drawString(MARGIN, HEIGHT - 43, "P / PLAYPOT KINGDOM")
    c.setFont("Helvetica", 8)
    c.setFillColor(MUTED)
    c.drawRightString(WIDTH - MARGIN, HEIGHT - 43, "WHITEPAPER")
    c.setStrokeColor(HexColor("#d9d2be"))
    c.setLineWidth(0.5)
    for y in [HEIGHT - 57, 58]:
        c.line(MARGIN, y, WIDTH - MARGIN, y)
    c.setFont("Times-Italic", 9)
    c.drawString(MARGIN, 40, CONTENT["title"])
    c.setFont("Helvetica", 8)
    c.drawRightString(WIDTH - MARGIN, 40, f"{doc.page - 1:02d}")


doc = WhitepaperDoc(str(OUTPUT), pagesize=(WIDTH, HEIGHT),
                    title="PlayPot Kingdom - The wealth of the Kingdom",
                    author="PlayPot", subject="Whitepaper", pageCompression=1,
                    invariant=1)
frame = Frame(MARGIN, 77, TEXT_WIDTH, HEIGHT - 159,
              leftPadding=0, rightPadding=0, topPadding=0, bottomPadding=0)
doc.addPageTemplates([
    PageTemplate(id="cover", frames=[frame], onPage=cover),
    PageTemplate(id="body", frames=[frame], onPage=body_page),
])
story = [Spacer(1, 1), NextPageTemplate("body"), PageBreak(),
         Paragraph("THE WEALTH OF THE KINGDOM", STYLES["eyebrow"]),
         Paragraph("Contents", STYLES["title"])]
for index, section in enumerate(CONTENT["sections"], start=1):
    story.append(Paragraph(
        f'<link href="#{section["id"]}">{index:02d} / {escape(section["title"])}</link>',
        STYLES["contents"]))

for section in CONTENT["sections"]:
    story.extend([PageBreak(), Paragraph(markup(section["eyebrow"]), STYLES["eyebrow"]),
                  ChapterTitle(section)])
    for text in section["paragraphs"]:
        first, separator, remainder = text.partition("\n")
        if separator and first.isupper() and len(first) < 70:
            story.append(Paragraph(markup(first), STYLES["subhead"]))
            text = remainder
        story.append(Paragraph(markup(text), STYLES["body"]))
    if section["id"] == "the-flywheel":
        story.extend([Spacer(1, 12), CycleDiagram()])

doc.build(story)
print(f"Wrote {OUTPUT}")

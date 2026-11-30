from dataclasses import dataclass
from functools import lru_cache
from io import BytesIO
from pathlib import Path
from xml.sax.saxutils import escape

from reportlab.lib import colors
from reportlab.lib.enums import TA_RIGHT
from reportlab.lib.styles import ParagraphStyle
from reportlab.lib.utils import ImageReader
from reportlab.pdfbase import pdfmetrics
from reportlab.pdfbase.ttfonts import TTFont
from reportlab.pdfgen import canvas
from reportlab.platypus import Paragraph

INK = colors.HexColor("#12243F")
MUTED = colors.HexColor("#475569")
SURFACE = colors.HexColor("#F5F7FC")
LINE = colors.HexColor("#E0E7F2")
BLUE = colors.HexColor("#2F77BD")
VIOLET = colors.HexColor("#7157BA")
MAGENTA = colors.HexColor("#B73D8C")
ASSETS = Path(__file__).resolve().parents[1] / "assets"


@dataclass(frozen=True)
class ReceiptDocument:
    number: str
    title: str
    institution: str
    amount_label: str
    amount: str
    fields: tuple[tuple[str, str | None], ...]
    logo: bytes | None = None


@lru_cache(maxsize=1)
def _register_fonts() -> None:
    for name, filename in (("Poppins", "Poppins-Regular.ttf"), ("Poppins-Bold", "Poppins-Bold.ttf")):
        if name not in pdfmetrics.getRegisteredFontNames():
            pdfmetrics.registerFont(TTFont(name, str(ASSETS / "fonts" / filename)))


def _paragraph(value: str, size: int, color, width: float, *, bold=False, alignment=0):
    style = ParagraphStyle(
        "Receipt",
        fontName="Poppins-Bold" if bold else "Poppins",
        fontSize=size,
        leading=size * 1.35,
        textColor=color,
        alignment=alignment,
    )
    paragraph = Paragraph(escape(value).replace("\n", "<br/>"), style)
    _, height = paragraph.wrap(width, 1000)
    return paragraph, height


def render_receipt_pdf(receipt: ReceiptDocument) -> bytes:
    _register_fonts()
    width, margin, content = 480, 32, 416
    institution, institution_height = _paragraph(receipt.institution, 19, colors.white, content - 44, bold=True)
    amount, amount_height = _paragraph(receipt.amount, 21, INK, content - 32, bold=True, alignment=TA_RIGHT)
    rows = [
        (label, *_paragraph(value, 10, INK, content - 130))
        for label, value in receipt.fields if value
    ]
    header_height = 101 + institution_height
    amount_height_box = max(58, amount_height + 24)
    height = 2 * margin + header_height + 20 + amount_height_box + 22 + sum(max(cell_height, 14) + 19 for _, _, cell_height in rows)

    output = BytesIO()
    pdf = canvas.Canvas(output, pagesize=(width, height))
    pdf.setTitle(f"{receipt.title} {receipt.number}")
    pdf.setAuthor(receipt.institution)

    top = height - margin
    left = margin
    right = width - margin
    header_box = pdf.beginPath()
    header_box.roundRect(left, top - header_height, content, header_height, 14)
    pdf.saveState()
    pdf.clipPath(header_box, stroke=0, fill=0)
    pdf.linearGradient(left, top, right, top - header_height, (BLUE, VIOLET, MAGENTA), positions=(0, 0.62, 1))
    pdf.restoreState()

    logo_source = BytesIO(receipt.logo) if receipt.logo else str(ASSETS / "pcm_logo.jpg")
    pdf.setFillColor(colors.white)
    pdf.roundRect(left + 18, top - 56, 38, 38, 8, fill=1, stroke=0)
    pdf.drawImage(ImageReader(logo_source), left + 21, top - 53, 32, 32, preserveAspectRatio=True, mask="auto")

    pdf.setFont("Poppins-Bold", 9)
    pdf.drawRightString(right - 18, top - 36, receipt.number)
    pdf.drawString(left + 18, top - 76, receipt.title.upper())
    institution.drawOn(pdf, left + 18, top - 83 - institution_height)

    y = top - header_height - 20
    pdf.setFillColor(SURFACE)
    pdf.roundRect(left, y - amount_height_box, content, amount_height_box, 11, fill=1, stroke=0)
    pdf.setFillColor(INK)
    pdf.setFont("Poppins-Bold", 9)
    pdf.drawString(left + 16, y - amount_height_box / 2 - 3, receipt.amount_label.upper())
    amount.drawOn(pdf, left + 16, y - (amount_height_box + amount_height) / 2)

    y -= amount_height_box + 22
    for label, value, cell_height in rows:
        pdf.setFillColor(MUTED)
        pdf.setFont("Poppins-Bold", 8)
        pdf.drawString(left + 8, y - 10, label.upper())
        value.drawOn(pdf, left + 130, y - cell_height)
        y -= max(cell_height, 14) + 9
        pdf.setStrokeColor(LINE)
        pdf.line(left, y, right, y)
        y -= 10

    pdf.showPage()
    pdf.save()
    return output.getvalue()

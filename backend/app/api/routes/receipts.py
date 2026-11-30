from decimal import Decimal

from fastapi import APIRouter, Depends, HTTPException
from fastapi.responses import Response
from jose import JWTError, jwt
from sqlalchemy.orm import Session

from ...db.session import get_db
from ...models import FundingRecord
from ...services.receipt_pdf import ReceiptDocument, render_receipt_pdf

router = APIRouter(prefix="/receipts", tags=["receipts"])


def receipt_pdf_response(document: ReceiptDocument, disposition: str) -> Response:
    return Response(
        render_receipt_pdf(document),
        media_type="application/pdf",
        headers={
            "Content-Disposition": f'{disposition}; filename="{document.number}.pdf"',
            "Cache-Control": "private, no-store",
            "Referrer-Policy": "no-referrer",
            "X-Robots-Tag": "noindex, nofollow",
        },
    )


def verify_receipt_link(token: str, key: str | None) -> None:
    if key:
        try:
            jwt.decode(token, key, algorithms=["HS256"], options={"require_exp": True})
            return
        except JWTError:
            pass
    raise HTTPException(status_code=404, detail="Receipt link is invalid or has expired")


@router.get("/shared/{receipt_id}/{token}")
def open_legacy_receipt_link(receipt_id: int, token: str, db: Session = Depends(get_db)):
    record = db.query(FundingRecord).filter_by(legacy_receipt_id=receipt_id).first()
    if record is None:
        raise HTTPException(status_code=404, detail="Receipt link is invalid or has expired")

    receipt = record.legacy_receipt
    verify_receipt_link(token, receipt.share_token)
    if (
        record.university_id != receipt.university_id
        or record.flow_direction != "inflow"
        or record.source_name != receipt.payer_name
        or record.designation != receipt.purpose
        or record.transaction_date != receipt.payment_date
        or record.channel != receipt.payment_method
        or record.currency != receipt.currency
        or Decimal(str(record.amount)) != receipt.amount
    ):
        raise HTTPException(status_code=404, detail="This receipt has changed. Ask the issuer for a new link.")

    return receipt_pdf_response(ReceiptDocument(
        number=receipt.number,
        title="Payment receipt",
        institution=receipt.institution_name,
        amount_label="Amount received",
        amount=f"{receipt.currency} {receipt.amount:,.2f}",
        fields=(
            ("Received from", receipt.payer_name),
            ("Payment for", receipt.purpose),
            ("Payment date", receipt.payment_date.strftime("%d %b %Y")),
            ("Payment method", receipt.payment_method),
            ("Payment reference", receipt.payment_reference),
            ("Issued by", receipt.issued_by_name),
        ),
        logo=receipt.institution_logo,
    ), "inline")

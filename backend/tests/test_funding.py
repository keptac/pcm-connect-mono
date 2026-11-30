from datetime import date, datetime, timedelta, timezone
from decimal import Decimal
from io import BytesIO
from secrets import token_urlsafe
from uuid import uuid4

import pytest
from fastapi import FastAPI, HTTPException, Request
from fastapi.testclient import TestClient
from jose import jwt
from PIL import Image
from pypdf import PdfReader
from sqlalchemy import create_engine
from sqlalchemy.orm import Session
from sqlalchemy.pool import StaticPool

from app.api.deps import get_current_user
from app.api.routes import funding, receipts
from app.db.base import Base
from app.db.session import get_db
from app.models import AuditLog, FundingRecord, Receipt, Role, University, User, UserRole
from app.services.analytics import funding_breakdown


@pytest.fixture()
def funding_client():
    engine = create_engine(
        "sqlite://", connect_args={"check_same_thread": False}, poolclass=StaticPool,
    )
    Base.metadata.create_all(engine)
    with Session(engine) as db:
        campus, other = University(name="Example Institute"), University(name="Other Campus")
        db.add_all([campus, other])
        db.flush()
        users = [
            ("issuer", "student_admin", campus.id),
            ("finance", "students_finance", campus.id),
            ("director", "director", campus.id),
            ("outsider", "finance_officer", other.id),
            ("general", "general_user", campus.id),
        ]
        for name, role_name, campus_id in users:
            role = Role(name=role_name)
            user = User(email=f"{name}@example.com", name=name, password_hash="test", university_id=campus_id)
            db.add_all([role, user])
            db.flush()
            db.add(UserRole(user_id=user.id, role_id=role.id))
        db.commit()

        app = FastAPI()
        app.include_router(funding.router)
        app.include_router(receipts.router)

        def current_user(request: Request):
            name = request.headers.get("X-Test-User")
            if not name:
                raise HTTPException(401)
            return db.query(User).filter_by(email=f"{name}@example.com").one()

        app.dependency_overrides[get_db] = lambda: db
        app.dependency_overrides[get_current_user] = current_user
        with TestClient(app) as client:
            yield client, db
    engine.dispose()


FINANCE = {"X-Test-User": "finance"}
CAMPUS_ADMIN = {"X-Test-User": "issuer"}
DIRECTOR = {"X-Test-User": "director"}
OTHER_CAMPUS = {"X-Test-User": "outsider"}


def add_entry(client, **fields):
    response = client.post("/funding", headers=FINANCE, json={
        "source_name": "Tariro & Sons",
        "designation": "Membership payment",
        "amount": 25.75,
        "currency": "USD",
        "transaction_date": "2026-01-14",
        "channel": "Bank transfer",
        "notes": "Internal ledger note",
        **fields,
    })
    assert response.status_code == 200, response.text
    return response.json()


def pdf_text(response):
    assert response.status_code == 200, response.text
    assert response.headers["content-type"] == "application/pdf"
    reader = PdfReader(BytesIO(response.content))
    assert reader.pages[0].images
    return reader.pages[0].extract_text()


def test_receipt_uses_existing_treasury_entry(funding_client):
    client, db = funding_client
    entry = add_entry(client)
    path = f"/funding/{entry['id']}/receipt"
    download = client.get(f"{path}/pdf", headers=DIRECTOR)
    assert download.headers["content-disposition"] == f'attachment; filename="{entry["receipt_number"]}.pdf"'
    text = pdf_text(download)
    for value in ["PAYMENT RECEIPT", "Example Institute", "Tariro & Sons", "USD 25.75", "Membership payment", entry["receipt_number"]]:
        assert value in text
    assert "Internal ledger note" not in text

    token = client.post(f"{path}/share", headers=CAMPUS_ADMIN).json()["token"]
    share_path = f"/funding/receipts/shared/{entry['id']}"
    share = client.get(f"{share_path}/{token}")
    assert share.headers["content-disposition"].startswith("inline")
    assert share.headers["cache-control"] == "private, no-store"
    assert pdf_text(share) == text
    assert client.get(f"{share_path}/invalid").status_code == 404
    assert db.query(FundingRecord).count() == 1
    assert db.query(Receipt).count() == 0

    key = db.get(FundingRecord, entry["id"]).receipt_share_key
    expired = jwt.encode(
        {"exp": datetime.now(timezone.utc) - timedelta(seconds=2)}, key, algorithm="HS256",
    )
    assert client.get(f"{share_path}/{expired}").status_code == 404
    other_entry = add_entry(client, source_name="Another payer")
    assert client.get(f"/funding/receipts/shared/{other_entry['id']}/{token}").status_code == 404

    edited = client.patch(f"/funding/{entry['id']}", headers=FINANCE, json={"amount": 27.50})
    assert edited.status_code == 200
    assert edited.json()["receipt_number"] == entry["receipt_number"]
    assert client.get(f"{share_path}/{token}").status_code == 404
    assert "USD 27.50" in pdf_text(client.get(f"{path}/pdf", headers=FINANCE))
    new_token = client.post(f"{path}/share", headers=FINANCE).json()["token"]
    assert "USD 27.50" in pdf_text(client.get(f"{share_path}/{new_token}"))
    assert client.delete(f"/funding/{entry['id']}", headers=FINANCE).status_code == 200
    assert client.get(f"{share_path}/{new_token}").status_code == 404


def test_expense_receipt_and_campus_access(funding_client):
    client, _ = funding_client
    entry = add_entry(client, flow_direction="outflow", receipt_category="Transport", source_name="City Transport")
    record_path = f"/funding/{entry['id']}"
    pdf_path = f"{record_path}/receipt/pdf"
    share_path = f"{record_path}/receipt/share"
    text = pdf_text(client.get(pdf_path, headers=DIRECTOR))
    assert "EXPENSE RECEIPT" in text
    assert "AMOUNT PAID" in text
    assert "PAID TO" in text
    assert "City Transport" in text

    assert client.get(pdf_path).status_code == 401
    assert client.get(pdf_path, headers={"X-Test-User": "general"}).status_code == 403
    assert client.post(share_path, headers=DIRECTOR).status_code == 403
    assert client.get(pdf_path, headers=OTHER_CAMPUS).status_code == 404
    assert client.post(share_path, headers=OTHER_CAMPUS).status_code == 404
    assert client.patch(record_path, headers=OTHER_CAMPUS, json={"amount": 100}).status_code == 404
    assert client.delete(record_path, headers=OTHER_CAMPUS).status_code == 404


def test_imported_receipt_preserves_number_branding_and_original_link(funding_client):
    client, db = funding_client
    entry = add_entry(client)
    record = db.get(FundingRecord, entry["id"])
    logo = BytesIO()
    Image.new("RGB", (32, 32), (45, 80, 180)).save(logo, "PNG")
    receipt = Receipt(
        university_id=record.university_id,
        institution_name="Example Institute",
        institution_logo=logo.getvalue(),
        payer_name="Tariro & Sons",
        purpose="Membership payment",
        amount=Decimal("25.75"),
        currency="USD",
        payment_date=date(2026, 1, 14),
        payment_method="Bank transfer",
        payment_reference="TRF-102",
        issued_by_name="Finance",
        submission_id=str(uuid4()),
        share_token=token_urlsafe(32),
    )
    record.legacy_receipt = receipt
    db.commit()

    ledger = client.get("/funding", headers=FINANCE).json()
    assert ledger[0]["receipt_number"] == receipt.number
    pdf = client.get(f"/funding/{record.id}/receipt/pdf", headers=FINANCE)
    assert f"{receipt.number}.pdf" in pdf.headers["content-disposition"]
    assert "TRF-102" in pdf_text(pdf)
    token = jwt.encode(
        {"exp": datetime.now(timezone.utc) + timedelta(days=1)}, receipt.share_token, algorithm="HS256",
    )
    legacy_link = f"/receipts/shared/{receipt.id}/{token}"
    assert "TRF-102" in pdf_text(client.get(legacy_link))
    updated = client.patch(f"/funding/{record.id}", headers=FINANCE, json={"amount": 100})
    assert updated.status_code == 200
    assert client.get(legacy_link).status_code == 404
    assert "USD 100.00" in pdf_text(client.get(f"/funding/{record.id}/receipt/pdf", headers=FINANCE))
    assert client.get("/receipts", headers=CAMPUS_ADMIN).status_code == 404


def test_classify_alumni_inflow_without_a_program(funding_client):
    client, _ = funding_client
    entry = add_entry(client)
    edited = client.patch(f"/funding/{entry['id']}", headers=FINANCE, json={"treasury": "alumni"})
    assert edited.status_code == 200
    assert edited.json()["treasury"] == "alumni"
    ledger = client.get("/funding", headers=FINANCE).json()
    assert ledger[0]["treasury"] == "alumni"
    assert ledger[0]["program_id"] is None
    assert "Alumni" in pdf_text(client.get(f"/funding/{entry['id']}/receipt/pdf", headers=FINANCE))


def test_treasury_transfer_pair_is_atomic_and_excluded_from_consolidated_totals(funding_client):
    client, db = funding_client
    add_entry(client, amount=100, treasury="alumni")
    payment = {
        "amount": "27.50",
        "currency": "usd",
        "transaction_date": "2026-01-14",
        "reporting_window": "monthly",
        "designation": "Student support",
    }
    transfer_id = str(uuid4())
    payload = {**payment, "transfer_id": transfer_id}
    edited_path = f"/funding/transfers/{transfer_id}"

    assert client.post("/funding/transfers", headers=DIRECTOR, json=payload).status_code == 403
    assert client.post("/funding/transfers", headers=FINANCE, json={**payload, "amount": "0"}).status_code == 422
    response = client.post("/funding/transfers", headers=FINANCE, json=payload)
    assert response.status_code == 201, response.text
    outflow, inflow = response.json()
    assert outflow["treasury"] == "alumni" and outflow["flow_direction"] == "outflow"
    assert inflow["treasury"] == "students" and inflow["flow_direction"] == "inflow"
    assert {item["amount"] for item in (outflow, inflow)} == {27.50}
    assert {item["currency"] for item in (outflow, inflow)} == {"USD"}
    assert outflow["transfer_id"] == inflow["transfer_id"] == transfer_id
    assert outflow["university_id"] == inflow["university_id"]
    assert "TREASURY" in pdf_text(client.get(f"/funding/{inflow['id']}/receipt/pdf", headers=FINANCE))
    assert client.post("/funding/transfers", headers=FINANCE, json=payload).json() == response.json()
    assert client.post("/funding/transfers", headers=FINANCE, json={**payload, "amount": "30"}).status_code == 409

    totals = funding_breakdown(db)
    assert totals["income_total"] == 100
    assert totals["expense_total"] == 0

    assert client.put(edited_path, headers=OTHER_CAMPUS, json=payment).status_code == 404
    assert client.delete(edited_path, headers=OTHER_CAMPUS).status_code == 404
    assert client.patch(f"/funding/{outflow['id']}", headers=FINANCE, json={"amount": 10}).status_code == 409
    assert client.delete(f"/funding/{inflow['id']}", headers=FINANCE).status_code == 409
    updated = client.put(edited_path, headers=FINANCE, json={**payment, "amount": "25"})
    assert updated.status_code == 200, updated.text
    assert [item["amount"] for item in updated.json()] == [25, 25]
    assert client.delete(edited_path, headers=FINANCE).status_code == 200
    assert db.query(FundingRecord).filter_by(transfer_id=transfer_id).count() == 0
    actions = db.query(AuditLog.action).filter_by(entity="funding_transfer", entity_id=transfer_id)
    assert {action for (action,) in actions} == {"create", "update", "delete"}
    assert actions.count() == 3

import json
from datetime import datetime, timedelta, timezone
from secrets import token_urlsafe
from uuid import UUID

from fastapi import APIRouter, Depends, HTTPException
from jose import jwt
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session, joinedload

from ...db.session import get_db
from ...models import AuditLog, FundingRecord, Program, Receipt, University, User
from ...schemas import FundingRecordCreate, FundingRecordPatch, FundingRecordRead
from ...schemas.funding_transfer import FundingTransferCreate, FundingTransferPayment
from ...services.audit_log import log_action
from ...services.receipt_pdf import ReceiptDocument
from ..deps import (
    FUNDING_RECEIPT_SHARE_ROLES,
    FUNDING_ROLES,
    FUNDING_WRITE_ROLES,
    apply_university_scope_filter,
    require_role,
    resolve_university_scope,
    resolve_visible_university_ids,
)

from .receipts import receipt_pdf_response, verify_receipt_link

router = APIRouter(prefix="/funding", tags=["funding"])
TREASURY_NAMES = {"alumni": "Alumni", "students": "Student Association"}
TRANSFER_CATEGORY = "Treasury Transfer"


def _normalize_category(value: str | None) -> str | None:
    return value.strip() if value and value.strip() else None


def _legacy_defaults(entry_type: str | None) -> tuple[str, str, str | None]:
    normalized = (entry_type or "").strip().lower()
    if normalized == "expense":
        return "outflow", "Other", "Expense"
    if normalized == "donation":
        return "inflow", "Donation", None
    if normalized == "zunde":
        return "inflow", "Zunde", None
    if normalized == "offering":
        return "inflow", "Offering", None
    if normalized in {"subscription", "subscriptions"}:
        return "inflow", "Subscriptions", None
    if normalized == "grant":
        return "inflow", "Other", "Grant"
    if normalized == "sponsorship":
        return "inflow", "Other", "Sponsorship"
    return "inflow", "Other", "Legacy receipt"


def _entry_type_from_receipt(direction: str, category: str) -> str:
    if direction == "outflow":
        return "expense"
    return category.strip().lower().replace(" ", "_")


def _normalize_receipt_payload(data: dict) -> dict:
    legacy_direction, legacy_category, legacy_detail = _legacy_defaults(data.get("entry_type"))
    direction = (data.get("flow_direction") or legacy_direction or "inflow").strip().lower()
    if direction not in {"inflow", "outflow"}:
        raise HTTPException(status_code=400, detail="Invalid flow direction")

    category = _normalize_category(data.get("receipt_category")) or legacy_category
    detail = _normalize_category(data.get("category_detail")) or legacy_detail
    reporting_window = (data.get("reporting_window") or "monthly").strip().lower()
    if reporting_window not in {"weekly", "monthly"}:
        raise HTTPException(status_code=400, detail="Reporting window must be weekly or monthly")
    if category == "Other" and not detail:
        raise HTTPException(status_code=400, detail="Specify the category detail when category is Other")
    if category != "Other":
        detail = None

    data["flow_direction"] = direction
    data["receipt_category"] = category
    data["category_detail"] = detail
    data["reporting_window"] = reporting_window
    data["entry_type"] = _entry_type_from_receipt(direction, category)
    return data


def _receipt_number(record: FundingRecord) -> str:
    if record.legacy_receipt:
        return record.legacy_receipt.number
    return f"TR-{record.id:06d}"


def _scoped_record(db: Session, user: User, record_id: int, *, lock: bool = False) -> FundingRecord:
    scope = resolve_visible_university_ids(db, user)
    query = apply_university_scope_filter(db.query(FundingRecord), FundingRecord, scope)
    if lock:
        query = query.with_for_update()
    record = query.filter(FundingRecord.id == record_id).first()
    if record is None:
        raise HTTPException(status_code=404, detail="Treasury entry not found")
    return record


def _serialize(record: FundingRecord) -> FundingRecordRead:
    flow_direction, receipt_category, category_detail = _legacy_defaults(record.entry_type)
    return FundingRecordRead(
        id=record.id,
        receipt_number=_receipt_number(record),
        treasury=record.treasury,
        transfer_id=record.transfer_id,
        university_id=record.university_id,
        university_name=record.university.name if record.university else "PCM Office / National Office",
        program_id=record.program_id,
        program_name=record.program.name if record.program else None,
        source_name=record.source_name,
        entry_type=record.entry_type,
        flow_direction=record.flow_direction or flow_direction,
        receipt_category=record.receipt_category or receipt_category,
        category_detail=record.category_detail or category_detail,
        reporting_window=record.reporting_window or "monthly",
        amount=record.amount,
        currency=record.currency,
        transaction_date=record.transaction_date,
        channel=record.channel,
        designation=record.designation,
        notes=record.notes,
        recorded_by=record.recorded_by,
        created_at=record.created_at,
    )


def _receipt_document(record: FundingRecord) -> ReceiptDocument:
    entry = _serialize(record)
    legacy = record.legacy_receipt
    is_expense = entry.flow_direction == "outflow"
    category = entry.category_detail if entry.receipt_category == "Other" and entry.category_detail else entry.receipt_category
    return ReceiptDocument(
        number=entry.receipt_number,
        title="Expense receipt" if is_expense else "Payment receipt",
        institution=entry.university_name,
        amount_label="Amount paid" if is_expense else "Amount received",
        amount=f"{entry.currency or 'USD'} {entry.amount:,.2f}",
        fields=(
            ("Paid to" if is_expense else "Received from", entry.source_name),
            ("Payment date", entry.transaction_date.strftime("%d %b %Y")),
            ("Treasury", TREASURY_NAMES.get(entry.treasury)),
            ("Category", category),
            ("Transfer reference", entry.transfer_id),
            ("Purpose", entry.designation),
            ("Payment method", entry.channel),
            ("Program", entry.program_name),
            ("Payment reference", legacy.payment_reference if legacy else None),
            ("Issued by", legacy.issued_by_name if legacy else None),
        ),
        logo=legacy.institution_logo if legacy and legacy.university_id == entry.university_id else None,
    )


@router.get("/{record_id}/receipt/pdf")
def download_funding_receipt(
    record_id: int,
    db: Session = Depends(get_db),
    user=Depends(require_role(FUNDING_ROLES)),
):
    return receipt_pdf_response(_receipt_document(_scoped_record(db, user, record_id)), "attachment")


@router.post("/{record_id}/receipt/share")
def share_funding_receipt(
    record_id: int,
    db: Session = Depends(get_db),
    user=Depends(require_role(FUNDING_RECEIPT_SHARE_ROLES)),
):
    record = _scoped_record(db, user, record_id, lock=True)
    if not record.receipt_share_key:
        record.receipt_share_key = token_urlsafe(32)
    expiry = datetime.now(timezone.utc) + timedelta(days=30)
    token = jwt.encode({"exp": expiry}, record.receipt_share_key, algorithm="HS256")
    db.commit()
    return {"token": token}


@router.get("/receipts/shared/{record_id}/{token}")
def open_funding_receipt(record_id: int, token: str, db: Session = Depends(get_db)):
    record = db.get(FundingRecord, record_id)
    verify_receipt_link(token, record.receipt_share_key if record else None)
    return receipt_pdf_response(_receipt_document(record), "inline")


@router.get("", response_model=list[FundingRecordRead])
def list_funding(
    university_id: int | None = None,
    conference_id: int | None = None,
    union_id: int | None = None,
    flow_direction: str | None = None,
    receipt_category: str | None = None,
    db: Session = Depends(get_db),
    user=Depends(require_role(FUNDING_ROLES)),
):
    scoped_university_ids = resolve_visible_university_ids(
        db,
        user,
        requested_university_id=university_id,
        requested_conference_id=conference_id,
        requested_union_id=union_id,
    )
    query = (
        db.query(FundingRecord)
        .options(joinedload(FundingRecord.legacy_receipt).load_only(Receipt.issued_at))
        .order_by(FundingRecord.transaction_date.desc(), FundingRecord.id.desc())
    )
    query = apply_university_scope_filter(query, FundingRecord, scoped_university_ids)
    if flow_direction:
        query = query.filter(FundingRecord.flow_direction == flow_direction)
    if receipt_category:
        query = query.filter(FundingRecord.receipt_category == receipt_category)
    return [_serialize(item) for item in query.all()]


def _transfer_values(payload: FundingTransferPayment) -> dict:
    values = payload.model_dump(exclude={"transfer_id", "university_id"})
    values["amount"] = float(payload.amount)
    return values


def _transfer_records(db: Session, user: User, transfer_id: str, *, lock: bool = False) -> list[FundingRecord]:
    scope = resolve_visible_university_ids(db, user)
    query = apply_university_scope_filter(db.query(FundingRecord), FundingRecord, scope)
    if lock:
        query = query.with_for_update()
    return query.filter(FundingRecord.transfer_id == transfer_id).order_by(FundingRecord.id).all()


def _transfer_pair(db: Session, user: User, transfer_id: str) -> list[FundingRecord]:
    records = _transfer_records(db, user, transfer_id, lock=True)
    if len(records) != 2 or records[0].university_id != records[1].university_id:
        raise HTTPException(status_code=404, detail="Treasury transfer not found")
    return records


def _audit_transfer(db: Session, user: User, action: str, transfer_id: str, records: list[FundingRecord]) -> None:
    db.add(AuditLog(
        actor_user_id=user.id,
        action=action,
        entity="funding_transfer",
        entity_id=transfer_id,
        meta_json=json.dumps({"funding_ids": [record.id for record in records], "university_id": records[0].university_id}),
    ))


@router.post("/transfers", response_model=list[FundingRecordRead], status_code=201)
def create_funding_transfer(
    payload: FundingTransferCreate,
    db: Session = Depends(get_db),
    user=Depends(require_role(FUNDING_WRITE_ROLES)),
):
    university_id = resolve_university_scope(db, user, payload.university_id)
    if university_id is None or db.get(University, university_id) is None:
        raise HTTPException(status_code=400, detail="Select the campus for this treasury transfer")

    transfer_id = str(payload.transfer_id)
    values = _transfer_values(payload)
    records = [
        FundingRecord(
            **values, university_id=university_id, treasury=treasury, transfer_id=transfer_id,
            source_name=TREASURY_NAMES[counterparty], flow_direction=direction, receipt_category=TRANSFER_CATEGORY,
            entry_type=_entry_type_from_receipt(direction, TRANSFER_CATEGORY), recorded_by=user.id,
        )
        for treasury, counterparty, direction in (("alumni", "students", "outflow"), ("students", "alumni", "inflow"))
    ]
    db.add_all(records)
    try:
        db.flush()
        _audit_transfer(db, user, "create", transfer_id, records)
        db.commit()
    except IntegrityError as exc:
        db.rollback()
        records = _transfer_records(db, user, transfer_id)
        if (
            len(records) != 2
            or any(record.university_id != university_id for record in records)
            or any(getattr(record, field) != value for record in records for field, value in values.items())
        ):
            raise HTTPException(status_code=409, detail="This transfer could not be recorded with the same reference") from exc

    return [_serialize(record) for record in records]


@router.put("/transfers/{transfer_id}", response_model=list[FundingRecordRead])
def update_funding_transfer(
    transfer_id: UUID,
    payload: FundingTransferPayment,
    db: Session = Depends(get_db),
    user=Depends(require_role(FUNDING_WRITE_ROLES)),
):
    records = _transfer_pair(db, user, str(transfer_id))
    values = _transfer_values(payload)
    for record in records:
        for key, value in values.items():
            setattr(record, key, value)
        record.receipt_share_key = token_urlsafe(32)
    _audit_transfer(db, user, "update", str(transfer_id), records)
    db.commit()
    return [_serialize(record) for record in records]


@router.delete("/transfers/{transfer_id}")
def delete_funding_transfer(
    transfer_id: UUID,
    db: Session = Depends(get_db),
    user=Depends(require_role(FUNDING_WRITE_ROLES)),
):
    records = _transfer_pair(db, user, str(transfer_id))
    _audit_transfer(db, user, "delete", str(transfer_id), records)
    for record in records:
        db.delete(record)
    db.commit()
    return {"status": "deleted"}


@router.post("", response_model=FundingRecordRead)
def create_funding_record(
    payload: FundingRecordCreate,
    db: Session = Depends(get_db),
    user=Depends(require_role(FUNDING_WRITE_ROLES)),
):
    scoped_university_id = resolve_university_scope(db, user, payload.university_id)
    if scoped_university_id is None and payload.treasury:
        raise HTTPException(status_code=400, detail="Select a campus to assign an alumni or student treasury")
    if scoped_university_id is None and payload.program_id:
        raise HTTPException(status_code=400, detail="HQ treasury records cannot be linked to a university program")
    if payload.program_id:
        program = db.query(Program).filter(Program.id == payload.program_id).first()
        if not program or program.university_id != scoped_university_id:
            raise HTTPException(status_code=400, detail="Program does not belong to this university")

    payload_data = _normalize_receipt_payload(payload.model_dump(exclude={"university_id"}))
    record = FundingRecord(
        **payload_data,
        university_id=scoped_university_id,
        recorded_by=user.id,
    )
    db.add(record)
    db.commit()
    db.refresh(record)
    log_action(db, user.id, "create", "funding_record", str(record.id), {"entry_type": record.entry_type})
    return _serialize(record)


@router.patch("/{record_id}", response_model=FundingRecordRead)
def update_funding_record(
    record_id: int,
    payload: FundingRecordPatch,
    db: Session = Depends(get_db),
    user=Depends(require_role(FUNDING_WRITE_ROLES)),
):
    record = _scoped_record(db, user, record_id, lock=True)

    if record.transfer_id:
        raise HTTPException(status_code=409, detail="Update both sides using the treasury transfer")
    updated_data = payload.model_dump(exclude_unset=True)
    target_university_id = updated_data["university_id"] if "university_id" in updated_data else record.university_id
    scoped_university_id = resolve_university_scope(db, user, target_university_id)
    target_program_id = updated_data["program_id"] if "program_id" in updated_data else record.program_id
    if scoped_university_id is None and updated_data.get("treasury", record.treasury):
        raise HTTPException(status_code=400, detail="Select a campus to assign an alumni or student treasury")
    if scoped_university_id is None and target_program_id:
        raise HTTPException(status_code=400, detail="HQ treasury records cannot be linked to a university program")
    if target_program_id:
        program = db.query(Program).filter(Program.id == target_program_id).first()
        if not program or program.university_id != scoped_university_id:
            raise HTTPException(status_code=400, detail="Program does not belong to this university")

    merged_data = {
        "source_name": record.source_name,
        "entry_type": record.entry_type,
        "flow_direction": record.flow_direction,
        "receipt_category": record.receipt_category,
        "category_detail": record.category_detail,
        "reporting_window": record.reporting_window,
        "amount": record.amount,
        "currency": record.currency,
        "transaction_date": record.transaction_date,
        "channel": record.channel,
        "designation": record.designation,
        "notes": record.notes,
        "program_id": record.program_id,
        "university_id": record.university_id,
    }
    merged_data.update(updated_data)
    merged_data["university_id"] = scoped_university_id
    updated_data = _normalize_receipt_payload(merged_data)

    for key, value in updated_data.items():
        setattr(record, key, value)
    # A share link should only open the version of the payment that was shared.
    record.receipt_share_key = token_urlsafe(32)
    db.commit()
    db.refresh(record)
    log_action(db, user.id, "update", "funding_record", str(record.id), {"entry_type": record.entry_type})
    return _serialize(record)


@router.delete("/{record_id}")
def delete_funding_record(
    record_id: int,
    db: Session = Depends(get_db),
    user=Depends(require_role(FUNDING_WRITE_ROLES)),
):
    record = _scoped_record(db, user, record_id, lock=True)

    if record.transfer_id:
        raise HTTPException(status_code=409, detail="Delete both sides using the treasury transfer")
    db.delete(record)
    db.commit()
    log_action(db, user.id, "delete", "funding_record", str(record_id), None)
    return {"status": "deleted"}

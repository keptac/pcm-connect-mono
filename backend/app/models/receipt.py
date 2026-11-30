from datetime import datetime

from sqlalchemy import CheckConstraint, Column, Date, DateTime, ForeignKey, Integer, LargeBinary, Numeric, String

from sqlalchemy.orm import deferred

from ..db.base import Base


class Receipt(Base):
    __tablename__ = "receipts"
    __table_args__ = (CheckConstraint("amount > 0", name="ck_receipts_positive_amount"),)

    id = Column(Integer, primary_key=True)
    university_id = Column(Integer, ForeignKey("universities.id"), index=True)
    institution_name = Column(String(255), nullable=False)
    institution_logo = deferred(Column(LargeBinary))
    payer_name = Column(String(160), nullable=False)
    purpose = Column(String(400), nullable=False)
    amount = Column(Numeric(14, 2), nullable=False)
    currency = Column(String(3), nullable=False)
    payment_date = Column(Date, nullable=False)
    payment_method = Column(String(60), nullable=False)
    payment_reference = Column(String(120))
    issued_by = Column(Integer, ForeignKey("users.id", ondelete="SET NULL"))
    issued_by_name = Column(String(255), nullable=False)
    issued_at = Column(DateTime, default=datetime.utcnow, nullable=False)
    submission_id = Column(String(36), unique=True, nullable=False)
    share_token = Column(String(43), unique=True, nullable=False)

    @property
    def number(self) -> str:
        return f"RCP-{self.issued_at.year}-{self.id:06d}"

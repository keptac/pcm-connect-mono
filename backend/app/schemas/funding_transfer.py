from datetime import date
from decimal import Decimal
from typing import Literal
from uuid import UUID

from pydantic import BaseModel, ConfigDict, Field, field_validator


class FundingTransferPayment(BaseModel):
    model_config = ConfigDict(str_strip_whitespace=True, extra="forbid")

    amount: Decimal = Field(gt=0, max_digits=14, decimal_places=2)
    currency: str = Field(pattern=r"^[A-Za-z]{3}$")
    transaction_date: date
    reporting_window: Literal["weekly", "monthly"] = "monthly"
    designation: str | None = None
    channel: str | None = None
    notes: str | None = None

    @field_validator("currency")
    @classmethod
    def normalize_currency(cls, value: str) -> str:
        return value.upper()


class FundingTransferCreate(FundingTransferPayment):
    transfer_id: UUID
    university_id: int | None = Field(default=None, gt=0)

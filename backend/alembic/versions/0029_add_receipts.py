"""Add issued digital receipts."""

import sqlalchemy as sa
from alembic import op

revision = "0029"
down_revision = "0028"
branch_labels = None
depends_on = None


def upgrade():
    op.create_table(
        "receipts",
        sa.Column("id", sa.Integer(), primary_key=True),
        sa.Column("university_id", sa.Integer(), sa.ForeignKey("universities.id")),
        sa.Column("institution_name", sa.String(255), nullable=False),
        sa.Column("institution_logo", sa.LargeBinary()),
        sa.Column("payer_name", sa.String(160), nullable=False),
        sa.Column("purpose", sa.String(400), nullable=False),
        sa.Column("amount", sa.Numeric(14, 2), nullable=False),
        sa.Column("currency", sa.String(3), nullable=False),
        sa.Column("payment_date", sa.Date(), nullable=False),
        sa.Column("payment_method", sa.String(60), nullable=False),
        sa.Column("payment_reference", sa.String(120)),
        sa.Column("issued_by", sa.Integer(), sa.ForeignKey("users.id", ondelete="SET NULL")),
        sa.Column("issued_by_name", sa.String(255), nullable=False),
        sa.Column("issued_at", sa.DateTime(), nullable=False),
        sa.Column("submission_id", sa.String(36), nullable=False, unique=True),
        sa.Column("share_token", sa.String(43), nullable=False, unique=True),
        sa.CheckConstraint("amount > 0", name="ck_receipts_positive_amount"),
    )
    op.create_index("ix_receipts_university_id", "receipts", ["university_id"])


def downgrade():
    op.drop_index("ix_receipts_university_id", table_name="receipts")
    op.drop_table("receipts")

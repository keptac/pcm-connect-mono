"""Move standalone receipts into the treasury ledger."""

import sqlalchemy as sa
from alembic import op

revision = "0030"
down_revision = "0029"
branch_labels = None
depends_on = None


def upgrade():
    with op.batch_alter_table("funding_records") as batch:
        batch.add_column(sa.Column("receipt_share_key", sa.String(43), nullable=True))
        batch.add_column(sa.Column("legacy_receipt_id", sa.Integer(), nullable=True))
        batch.create_foreign_key("fk_funding_legacy_receipt", "receipts", ["legacy_receipt_id"], ["id"])
        batch.create_unique_constraint("uq_funding_legacy_receipt", ["legacy_receipt_id"])

    # Keep the original receipt for its issued number, logo, reference and share links.
    op.execute("""
        INSERT INTO funding_records (
            university_id, source_name, entry_type, flow_direction, receipt_category,
            category_detail, reporting_window, amount, currency, transaction_date,
            channel, designation, recorded_by, created_at, legacy_receipt_id
        )
        SELECT
            university_id, payer_name, 'other', 'inflow', 'Other', 'Payment receipt',
            'monthly', amount, currency, payment_date, payment_method, purpose,
            issued_by, issued_at, id
        FROM receipts
    """)


def downgrade():
    op.execute("DELETE FROM funding_records WHERE legacy_receipt_id IS NOT NULL")
    with op.batch_alter_table("funding_records") as batch:
        batch.drop_constraint("uq_funding_legacy_receipt", type_="unique")
        batch.drop_constraint("fk_funding_legacy_receipt", type_="foreignkey")
        batch.drop_column("legacy_receipt_id")
        batch.drop_column("receipt_share_key")

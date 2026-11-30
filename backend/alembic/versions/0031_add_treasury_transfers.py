"""Classify treasury entries and link the two sides of internal transfers."""

import sqlalchemy as sa
from alembic import op

revision = "0031"
down_revision = "0030"
branch_labels = None
depends_on = None

TREASURY_CHECK = "treasury IN ('alumni', 'students')"
TRANSFER_CHECK = (
    "transfer_id IS NULL OR (university_id IS NOT NULL AND treasury IS NOT NULL "
    "AND flow_direction IS NOT NULL AND ((treasury = 'alumni' AND flow_direction = 'outflow') "
    "OR (treasury = 'students' AND flow_direction = 'inflow')))"
)


def upgrade():
    with op.batch_alter_table("funding_records") as batch:
        batch.add_column(sa.Column("treasury", sa.String(16)))
        batch.add_column(sa.Column("transfer_id", sa.String(36)))
        batch.create_check_constraint("ck_funding_treasury", TREASURY_CHECK)
        batch.create_check_constraint("ck_funding_transfer_side", TRANSFER_CHECK)
        batch.create_unique_constraint("uq_funding_transfer_side", ["transfer_id", "flow_direction"])


def downgrade():
    with op.batch_alter_table("funding_records") as batch:
        batch.drop_constraint("uq_funding_transfer_side", type_="unique")
        batch.drop_constraint("ck_funding_transfer_side", type_="check")
        batch.drop_constraint("ck_funding_treasury", type_="check")
        batch.drop_column("transfer_id")
        batch.drop_column("treasury")

import sqlalchemy as sa
from alembic import op

revision = "b2"
down_revision = "a1"


def upgrade():
    op.add_column("invoices", sa.Column("total", sa.Numeric(), nullable=False, server_default="0"))
    op.drop_column("invoices", "note")
    op.alter_column("invoices", "number", new_column_name="code", nullable=True)
    op.drop_table("scratch")


def downgrade():
    op.drop_column("invoices", "total")

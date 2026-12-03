from typing import Optional

from sqlalchemy import Column, ForeignKey, Integer, String, Table, MetaData
from sqlalchemy.orm import DeclarativeBase, Mapped, mapped_column


class Base(DeclarativeBase):
    pass


class Account(Base):
    __tablename__ = "accounts"

    id: Mapped[int] = mapped_column(primary_key=True)
    email: Mapped[str] = mapped_column(String(255), unique=True)
    nickname: Mapped[Optional[str]] = mapped_column(String(50))
    age: Mapped[int | None] = mapped_column()
    owner_id: Mapped[int] = mapped_column(ForeignKey("accounts.id"), server_default="0")


class Legacy(Base):
    __tablename__ = "legacy"
    id = Column(Integer, primary_key=True)
    label = Column("label_text", String(10), nullable=False)


audit = Table("audit", MetaData(), Column("id", Integer, primary_key=True), Column("who", String))

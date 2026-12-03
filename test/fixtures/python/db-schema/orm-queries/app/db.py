from sqlalchemy import Column, Integer, String, Table, MetaData, delete, insert, select, update
from sqlalchemy.orm import Mapped, declarative_base, mapped_column

Base = declarative_base()
metadata = MetaData()


class User(Base):
    __tablename__ = "users"
    id: Mapped[int] = mapped_column(primary_key=True)
    email: Mapped[str] = mapped_column(String(100))
    display_name: Mapped[str] = mapped_column("name", String(50))


class Order(Base):
    __tablename__ = "orders"
    id = Column(Integer, primary_key=True)
    total = Column(Integer)
    user_id = Column(Integer)


events = Table("events", metadata, Column("id", Integer), Column("kind", String))


def listing(session):
    return session.execute(select(User.id, User.display_name).where(User.email == "x").order_by(User.id))


def joined(session):
    return session.query(User).join(Order, Order.user_id == User.id).filter(Order.total > 5).all()


def by_email(session):
    return session.query(User).filter_by(email="x").first()


def add(session):
    session.add(User(email="x", display_name="n"))


def change(session):
    return session.execute(update(User).where(User.id == 1).values(email="y"))


def gone(session):
    return session.execute(delete(Order).where(Order.id == 1))


def seed(session):
    return session.execute(insert(User).values({"email": "z"}))


def core(conn):
    return conn.execute(select(events.c.kind).where(events.c.id == 1))

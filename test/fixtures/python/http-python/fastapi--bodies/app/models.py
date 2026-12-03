from typing import List, Optional

from pydantic import BaseModel, Field


class Address(BaseModel):
    street: str
    city: Optional[str] = None


class Line(BaseModel):
    sku: str
    unit_price: int = Field(alias="unitPrice")


class Base(BaseModel):
    id: int


class Order(Base):
    owner: str
    address: Address
    lines: List[Line]
    note: "Optional[str]" = None
    _internal: int = 0

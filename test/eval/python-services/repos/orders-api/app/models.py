from typing import List, Optional

from pydantic import BaseModel


class Owner(BaseModel):
    name: str
    email: Optional[str] = None


class Line(BaseModel):
    sku: str
    qty: int


class OrderIn(BaseModel):
    owner_id: int
    lines: List[Line]
    note: Optional[str] = None


class OrderOut(BaseModel):
    id: int
    status: str
    owner: Owner
    total: int

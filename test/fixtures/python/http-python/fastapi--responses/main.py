from typing import List, Optional

from fastapi import FastAPI, HTTPException
from fastapi.responses import JSONResponse
from pydantic import BaseModel

app = FastAPI()


class Owner(BaseModel):
    name: str


class Item(BaseModel):
    id: int
    owner: Owner
    tags: List[str] = []


def to_dto(row):
    return {"id": row.id, "total": row.total, "lines": [{"sku": line.sku} for line in row.lines]}


@app.get("/items/{item_id}", response_model=Item)
def get_item(item_id: int):
    return {"id": item_id, "ignored": True}


@app.get("/items", response_model=List[Item])
def list_items():
    return []


@app.get("/typed/{item_id}")
def typed(item_id: int) -> Optional[Item]:
    return None


@app.get("/orders/{order_id}")
def get_order(order_id: int):
    row = load(order_id)
    if row is None:
        return JSONResponse({"error": "missing"}, status_code=404)
    return to_dto(row)

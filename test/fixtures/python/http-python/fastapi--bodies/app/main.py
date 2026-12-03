from typing import Annotated

from fastapi import Body, FastAPI, Header, Query, Request

from .models import Address, Order

app = FastAPI()


@app.post("/orders")
def create(order: Order, dry_run: bool = Query(False), token: str = Header()):
    return order


@app.put("/ship")
def ship(address: Address, order: Order):
    return address


@app.put("/ship2")
def ship2(address: Annotated[Address, Body(embed=True)]):
    return address


@app.post("/raw")
async def raw(request: Request):
    data = await request.json()
    for line in data["lines"]:
        print(line["sku"])
    return data.get("owner")

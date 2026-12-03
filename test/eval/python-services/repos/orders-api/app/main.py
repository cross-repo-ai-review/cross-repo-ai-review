from fastapi import FastAPI, Header, HTTPException

from .models import OrderIn, OrderOut

app = FastAPI()


@app.post(
    "/orders",
    response_model=OrderOut,
    status_code=201,
    responses={409: {"description": "duplicate order"}},
)
def create_order(order: OrderIn, x_service_key: str = Header()):
    if order.note == "duplicate":
        raise HTTPException(status_code=409, detail="duplicate")
    return {"id": 1, "status": "new", "owner": {"name": "ada"}, "total": 10}


@app.get("/orders/{order_id}", response_model=OrderOut)
def get_order(order_id: int):
    if order_id < 0:
        raise HTTPException(status_code=404)
    return {"id": order_id, "status": "paid", "owner": {"name": "ada"}, "total": 10}


@app.get("/orders")
def list_orders():
    return [{"id": 1, "total": 10}]

from fastapi import FastAPI, HTTPException, status
from fastapi.responses import JSONResponse

app = FastAPI()


@app.post("/orders", status_code=201, responses={409: {"description": "duplicate"}})
def create_order(order: dict):
    if order.get("id") is None:
        raise HTTPException(status_code=422, detail="id is required")
    return order


@app.delete("/orders/{order_id}", status_code=status.HTTP_204_NO_CONTENT)
def delete_order(order_id: int):
    if order_id < 0:
        raise HTTPException(404)
    if order_id == 0:
        return JSONResponse({"error": "busy"}, status_code=status.HTTP_409_CONFLICT)


@app.get("/orders/{order_id}")
def get_order(order_id: int):
    code = 404
    raise HTTPException(status_code=code)

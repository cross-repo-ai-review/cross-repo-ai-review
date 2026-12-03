from typing import Annotated

from fastapi import FastAPI, Header, Request

app = FastAPI()


@app.get("/items")
def items(x_token: str = Header(), user_agent: Annotated[str, Header()] = ""):
    return []


@app.get("/orders")
def orders(trace: str = Header(alias="X-Trace-Id"), raw: str = Header(convert_underscores=False)):
    return []


@app.get("/raw")
def raw(request: Request):
    tenant = request.headers["X-Tenant"]
    return request.headers.get("Accept-Language", tenant)


@app.get("/none")
def none(q: str = ""):
    return []

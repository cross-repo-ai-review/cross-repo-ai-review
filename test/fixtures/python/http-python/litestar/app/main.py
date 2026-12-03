from litestar import Controller, Litestar, Router, delete, get, post, route
from litestar.enums import HttpMethod


@get("/health")
async def health() -> str:
    return "ok"


class OrderController(Controller):
    path = "/orders"

    @get()
    async def list_orders(self) -> list:
        return []

    @get("/{order_id:int}")
    async def get_order(self, order_id: int) -> dict:
        return {}

    @post()
    async def create(self, data: dict) -> dict:
        return data

    @delete(["/{order_id:int}", "/by-ref/{ref:str}"])
    async def remove(self, order_id: int) -> None:
        ...


@route("/sync", http_method=[HttpMethod.PUT, HttpMethod.PATCH])
async def sync() -> None:
    ...


api = Router(path="/api", route_handlers=[OrderController, sync])
app = Litestar(route_handlers=[health, api])

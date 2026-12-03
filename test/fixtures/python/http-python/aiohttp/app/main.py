from aiohttp import web

routes = web.RouteTableDef()


@routes.get("/items/{item_id}")
async def get_item(request):
    ...


@routes.view("/carts/{cart_id}")
class CartView(web.View):
    async def get(self):
        ...

    async def put(self):
        ...


async def health(request):
    ...


admin = web.Application()
admin.router.add_get("/stats", health)

app = web.Application()
app.add_routes(routes)
app.add_routes([web.post("/items", health), web.route("*", "/echo", health)])
app.router.add_route("DELETE", "/items/{item_id}", health)
app.add_subapp("/admin", admin)

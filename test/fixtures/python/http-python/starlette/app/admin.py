from starlette.routing import Route, Router


async def stats(request):
    ...


admin_app = Router(routes=[Route("/stats", stats)])

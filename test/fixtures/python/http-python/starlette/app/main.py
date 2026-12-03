from starlette.applications import Starlette
from starlette.endpoints import HTTPEndpoint
from starlette.routing import Mount, Route

from app.admin import admin_app


async def health(request):
    ...


class UserEndpoint(HTTPEndpoint):
    async def get(self, request):
        ...

    async def delete(self, request):
        ...


api_routes = [
    Route("/users", list_users, methods=["GET", "POST"]),
    Route("/users/{user_id:int}", UserEndpoint),
]

app = Starlette(
    routes=[
        Route("/health", health),
        Mount("/api/v1", routes=api_routes),
        Mount("/admin", app=admin_app),
    ]
)

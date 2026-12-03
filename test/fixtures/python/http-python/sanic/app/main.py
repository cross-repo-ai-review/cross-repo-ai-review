from sanic import Blueprint, Sanic
from sanic.views import HTTPMethodView

app = Sanic("shop")
users = Blueprint("users", url_prefix="/users")
legacy = Blueprint("legacy", url_prefix="/old")
v1 = Blueprint.group(users, url_prefix="/v1")


@app.get("/health")
async def health(request):
    ...


@users.route("/<user_id:int>", methods=["GET", "PATCH"])
async def user(request, user_id):
    ...


@legacy.get("/ping")
async def ping(request):
    ...


class Basket(HTTPMethodView):
    async def get(self, request):
        ...

    async def post(self, request):
        ...


app.add_route(Basket.as_view(), "/basket")
app.blueprint(v1)
app.blueprint(legacy, url_prefix="/legacy")

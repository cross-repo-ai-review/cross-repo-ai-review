import flask

cart_bp = flask.Blueprint("cart", __name__, url_prefix="/cart")


@cart_bp.get("/items/<item>")
def item(item):
    ...

from flask import Flask
from shop.cart import cart_bp

app = Flask(__name__)
app.register_blueprint(cart_bp, url_prefix="/basket")


@app.route("/")
def index():
    return "ok"


@app.route("/orders/<int:order_id>", methods=["GET", "DELETE"])
def order(order_id):
    ...


@app.post("/login")
def login():
    ...

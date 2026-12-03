from flask import Flask, jsonify

app = Flask(__name__)


def present(order):
    data = {"id": order.id}
    data["owner"] = {"name": order.owner}
    return data


@app.get("/orders/<int:order_id>")
def get_order(order_id):
    order = load(order_id)
    if order is None:
        return jsonify({"error": "missing"}), 404
    return jsonify(present(order))


@app.get("/orders")
def list_orders():
    return jsonify([{"id": o.id, "total": o.total} for o in load_all()])


@app.post("/orders")
def create_order():
    return jsonify(id=1, status="new"), 201


@app.get("/health")
def health():
    return "ok"

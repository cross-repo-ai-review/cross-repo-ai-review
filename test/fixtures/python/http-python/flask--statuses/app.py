from flask import Flask, abort, jsonify, make_response

app = Flask(__name__)


@app.post("/orders")
def create_order():
    return jsonify({"id": 1}), 201


@app.get("/orders/<int:order_id>")
def get_order(order_id):
    if order_id < 0:
        abort(404)
    if order_id == 0:
        return make_response("busy", 409)
    return jsonify({"id": order_id})


@app.delete("/orders/<int:order_id>")
def delete_order(order_id):
    code = 204
    return "", code

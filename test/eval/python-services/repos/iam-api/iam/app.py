from flask import Flask, abort, jsonify, request

app = Flask(__name__)


def present(user):
    return {"id": user["id"], "fullName": user["name"], "roles": user["roles"]}


@app.get("/users/<int:user_id>")
def get_user(user_id):
    user = lookup(user_id)
    if user is None:
        abort(404)
    return jsonify(present(user))


@app.post("/auth/verify")
def verify():
    token = request.headers["X-Auth-Token"]
    body = request.get_json()
    return jsonify({"valid": check(token, body["audience"]), "subject": "ada"})

import flask
from flask import Flask, request as req

app = Flask(__name__)


@app.get("/items")
def items():
    token = req.headers["X-Token"]
    return {"token": token}


@app.get("/orders")
def orders():
    return {"lang": flask.request.headers.get("Accept-Language")}


@app.get("/none")
def none():
    return {"ok": True}

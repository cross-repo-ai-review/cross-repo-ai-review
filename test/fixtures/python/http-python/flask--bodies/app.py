from flask import Flask, request

app = Flask(__name__)


@app.post("/orders")
def create():
    data = request.get_json()
    owner = data["owner"]
    first = data["lines"][0]["sku"]
    prices = [line["unitPrice"] for line in data["lines"]]
    return {"owner": owner, "first": first, "prices": prices, "note": data.get("note")}


@app.post("/form")
def form():
    return request.form["name"] + request.form.get("email", "")


@app.post("/none")
def none():
    return request.args["q"]

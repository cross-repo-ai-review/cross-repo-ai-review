import os

import requests

ORDERS = os.environ["ORDERS_URL"]
IAM = os.environ["IAM_URL"]
KEY = os.environ["SERVICE_KEY"]


def place_order(owner_id, lines):
    payload = {"owner_id": owner_id, "lines": [{"sku": l.sku, "qty": l.qty} for l in lines]}
    response = requests.post(f"{ORDERS}/orders", json=payload, headers={"X-Service-Key": KEY})
    if response.status_code == 409:
        return None
    order = response.json()
    return order["id"], order["owner"]["name"]


def load_user(user_id):
    user = requests.get(f"{IAM}/users/{user_id}").json()
    return user["fullName"], user["roles"]


def verify(token):
    reply = requests.post(
        f"{IAM}/auth/verify", json={"audience": "checkout"}, headers={"X-Auth-Token": token}
    )
    return reply.json()["valid"]

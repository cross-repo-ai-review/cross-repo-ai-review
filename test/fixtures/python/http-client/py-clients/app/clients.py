import os

import aiohttp
import httpx
import requests
from requests import post

CATALOG = os.environ["CATALOG_URL"]
ORDERS = os.getenv("ORDERS_URL", "http://localhost:8001")
session = requests.Session()


def list_products():
    return requests.get(f"{CATALOG}/v1/products", timeout=5)


def get_product(product_id):
    return session.get(CATALOG + "/v1/products/" + str(product_id) + "?expand=1")


def create_product(body):
    return post(f"{CATALOG}/v1/products", json=body)


def place_order(body):
    with httpx.Client(base_url=ORDERS) as client:
        return client.post("/orders", json=body)


class Billing:
    def __init__(self):
        self.http = httpx.AsyncClient(base_url="https://billing.example.com/api")

    async def invoice(self, invoice_id):
        return await self.http.get(f"/invoices/{invoice_id}")


async def ping():
    async with aiohttp.ClientSession() as s:
        async with s.get("https://status.example.com/ping") as resp:
            return resp.status


def generic(method, path):
    requests.request("DELETE", "/api/cart")
    requests.request(method, f"{CATALOG}/v1/x")
    requests.get(url)
    cache.get("/not/http")

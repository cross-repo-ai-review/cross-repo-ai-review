import os

import httpx

ORDERS = os.environ["ORDERS_URL"]


async def order_total(order_id):
    async with httpx.AsyncClient(base_url=ORDERS) as client:
        r = await client.get(f"/orders/{order_id}")
        if r.status_code == 404:
            return 0
        return r.json()["total"]


def all_orders():
    return [row["total"] for row in httpx.get(f"{ORDERS}/orders").json()]

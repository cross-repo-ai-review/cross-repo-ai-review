import httpx
import requests

BASE = "http://invoices.internal"


def line_dto(line):
    return {"sku": line.sku, "unitPrice": line.price}


def create_invoice(order):
    payload = {"owner": order.owner, "lines": [line_dto(l) for l in order.lines]}
    response = requests.post(
        f"{BASE}/invoices",
        json=payload,
        headers={"X-Service-Key": KEY, "Accept": "application/json"},
    )
    if response.status_code == 409:
        return None
    if response.status_code in (502, 503):
        raise RuntimeError("retry")
    body = response.json()
    for line in body["lines"]:
        print(line["total"])
    return body["id"], body.get("owner")["name"]


async def fetch(invoice_id):
    async with httpx.AsyncClient(base_url=BASE) as client:
        r = await client.get(f"/invoices/{invoice_id}", headers={**extra, "X-Trace": "1"})
        data = r.json()
        return data["status"]


def ignored():
    return requests.get(f"{BASE}/health").text

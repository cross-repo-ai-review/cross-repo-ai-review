import os
from os import environ, getenv

CATALOG_URL = os.environ["CATALOG_URL"]
ORDERS_URL = os.environ.get("ORDERS_URL", "http://localhost:4003")
DEBUG = getenv("DEBUG")
REGION = environ["REGION"]
os.environ["TZ"] = "UTC"
OTHER = config.get("NOT_ENV")

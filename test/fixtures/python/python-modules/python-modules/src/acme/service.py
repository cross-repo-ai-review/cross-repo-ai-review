import json
import os

import requests
import yaml
from pydantic import BaseModel, Field
from requests import Session

from acme.utils import parse
from .models import Client

session = Session(max_retries=2)
config = yaml.safe_load(open("c.yml"))
response = requests.get("http://x", timeout=3)
other = requests.post("http://x", json={}, headers={})
Model = BaseModel

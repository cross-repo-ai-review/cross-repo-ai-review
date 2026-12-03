from dataclasses import dataclass, field
from typing import Optional, TypedDict

from pydantic import BaseModel


@dataclass
class Order:
    id: int
    note: Optional[str] = None
    tags: list[str] = field(default_factory=list)


class Point(TypedDict):
    x: int
    y: int


class Settings(BaseModel):
    name: str = "x"
    retries: int


class Client:
    def __init__(self, base_url: str, retries: int = 3):
        self.base_url = base_url

    def get(self, path, *, timeout: float = 1.0) -> bytes:
        ...

    def _private(self):
        ...

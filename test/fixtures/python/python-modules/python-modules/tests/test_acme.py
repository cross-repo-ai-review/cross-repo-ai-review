import pytest
from acme.utils import parse


def test_parse():
    assert parse("x") == {}

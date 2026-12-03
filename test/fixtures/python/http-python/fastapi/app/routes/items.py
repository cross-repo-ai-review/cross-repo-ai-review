from fastapi import APIRouter

router = APIRouter()
orphan = APIRouter(prefix="/orphans")


@router.post("/items")
def create_item():
    ...


@orphan.delete("/{id}")
def drop():
    ...

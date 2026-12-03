from fastapi import APIRouter

router = APIRouter(prefix="/users")


@router.get("/")
def list_users():
    ...


@router.get("/{user_id}")
def get_user(user_id: int):
    ...


@router.api_route("/{user_id}/avatar/{file_path:path}", methods=["PUT", "POST"])
def avatar(user_id: int, file_path: str):
    ...

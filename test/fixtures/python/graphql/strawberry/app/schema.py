import enum
from typing import Annotated, List, Optional, Union

import strawberry
from strawberry.types import Info


@strawberry.enum
class Role(enum.Enum):
    ADMIN = "admin"
    MEMBER = "member"


@strawberry.interface
class Node:
    id: strawberry.ID


@strawberry.type
class Post(Node):
    title: str
    body: Optional[str] = None


@strawberry.type(name="Member")
class User(Node):
    email: str
    display_name: str | None
    role: Role
    tags: list[Optional[str]]
    password_hash: strawberry.Private[str]

    @strawberry.field
    def posts(self, info: Info, first: int = 10) -> List["Post"]:
        return []


SearchResult = Annotated[Union[User, Post], strawberry.union("SearchResult")]


@strawberry.input
class CreateUserInput:
    email: str
    display_name: Optional[str] = None
    role: Role = Role.MEMBER


@strawberry.type
class RootQuery:
    @strawberry.field
    def user(self, id: strawberry.ID) -> Optional[User]:
        return None

    @strawberry.field(name="search")
    def find(self, phrase: str) -> list[SearchResult]:
        return []


@strawberry.type
class Mutation:
    @strawberry.mutation
    def create_user(self, input: CreateUserInput) -> User:
        raise NotImplementedError


schema = strawberry.Schema(query=RootQuery, mutation=Mutation)

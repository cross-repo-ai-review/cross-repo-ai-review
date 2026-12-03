from fastapi import FastAPI
from .routes import users
from .routes.items import router as items_router

app = FastAPI()


@app.get("/health")
async def health():
    return {"ok": True}


app.include_router(users.router, prefix="/api")
app.include_router(items_router, prefix="/api/v2")

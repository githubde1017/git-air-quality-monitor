from __future__ import annotations

from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Annotated

import asyncpg
from fastapi import Depends, FastAPI, HTTPException
from fastapi.responses import FileResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel

from . import config, pipeline
from .models import StationRoseFile

STATIC = Path(__file__).resolve().parent / "static"


class StationOut(BaseModel):
    station_id: str
    name: str
    county: str | None
    lon: float
    lat: float
    hours: int


class Health(BaseModel):
    status: str
    stations: int
    hourly_rows: int
    cpf_rows: int


@asynccontextmanager
async def lifespan(app: FastAPI) -> AsyncIterator[None]:
    app.state.pool = await asyncpg.create_pool(config.DATABASE_URL, min_size=1, max_size=4)
    yield
    await app.state.pool.close()


app = FastAPI(title="空品污染源分析（本機）", lifespan=lifespan)


async def db() -> AsyncIterator[asyncpg.Connection]:
    async with app.state.pool.acquire() as conn:
        yield conn


Db = Annotated[asyncpg.Connection, Depends(db)]


@app.get("/health")
async def health(conn: Db) -> Health:
    r = await conn.fetchrow(
        "SELECT (SELECT count(*) FROM station) AS s, (SELECT count(*) FROM moenv_hourly) AS h, (SELECT count(*) FROM cpf_result) AS c")
    if not r["c"]:
        raise HTTPException(503, "還沒有分析結果")
    return Health(status="ok", stations=r["s"], hourly_rows=r["h"], cpf_rows=r["c"])


@app.get("/api/stations")
async def stations(conn: Db) -> list[StationOut]:
    rows = await conn.fetch(
        """SELECT s.station_id, s.name, s.county, ST_X(s.geom) AS lon, ST_Y(s.geom) AS lat, count(h.ts) AS hours
           FROM station s JOIN moenv_hourly h USING (station_id)
           WHERE EXISTS (SELECT 1 FROM cpf_result c WHERE c.station_id = s.station_id) GROUP BY s.station_id ORDER BY s.county, s.name""")
    return [StationOut(**dict(r)) for r in rows]


@app.get("/api/roses/{station_id}")
async def rose(station_id: str, conn: Db) -> StationRoseFile:
    doc = await pipeline.station_file(conn, station_id)
    if doc is None:
        raise HTTPException(404, "沒有這個測站的分析結果")
    return doc


@app.get("/", include_in_schema=False)
async def index() -> FileResponse:
    return FileResponse(STATIC / "index.html")


app.mount("/static", StaticFiles(directory=STATIC), name="static")

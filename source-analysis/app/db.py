from __future__ import annotations

import asyncio

import asyncpg

from .config import DATABASE_URL, SCHEMA_SQL


async def connect(url: str = DATABASE_URL, tries: int = 20) -> asyncpg.Connection:
    """資料庫剛啟動時會拒絕連線，稍等再試；帳密錯誤則直接拋出。"""
    for i in range(tries):
        try:
            return await asyncpg.connect(url)
        except (OSError, asyncpg.CannotConnectNowError):
            if i == tries - 1:
                raise
            await asyncio.sleep(1)
    raise RuntimeError("unreachable")


async def init_schema(conn: asyncpg.Connection) -> None:
    await conn.execute(SCHEMA_SQL.read_text(encoding="utf-8"))

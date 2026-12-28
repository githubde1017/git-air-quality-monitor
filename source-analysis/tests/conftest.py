from __future__ import annotations

import csv
import json
from collections.abc import AsyncIterator, Iterable
from pathlib import Path

import asyncpg
import pytest
import pytest_asyncio

from app import config, db


class Results:
    """驗收數據寫到 repo 的 02_data/。"""

    def __init__(self, folder: Path) -> None:
        folder.mkdir(parents=True, exist_ok=True)
        self.folder = folder

    def csv(self, name: str, header: list[str], rows: Iterable[Iterable[object]]) -> None:
        with (self.folder / name).open("w", encoding="utf-8-sig", newline="") as f:   # BOM：Excel 直接開不會亂碼
            w = csv.writer(f)
            w.writerow(header)
            w.writerows(rows)

    def json(self, name: str, data: object) -> None:
        (self.folder / name).write_text(json.dumps(data, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")


@pytest.fixture(scope="session")
def results() -> Results:
    return Results(config.RESULTS)


@pytest.fixture(scope="session")
def sample() -> Path:
    files = sorted(config.SAMPLE.glob("*.csv.gz"))
    assert files, "data/sample 沒有樣本"
    return files[0]


@pytest_asyncio.fixture
async def conn() -> AsyncIterator[asyncpg.Connection]:
    """每次用全新的測試資料庫，不碰正式的 air 資料庫。"""
    admin = await db.connect()
    await admin.execute("DROP DATABASE IF EXISTS air_test WITH (FORCE)")
    await admin.execute("CREATE DATABASE air_test")
    c = await db.connect(config.DATABASE_URL.rsplit("/", 1)[0] + "/air_test")
    try:
        await db.init_schema(c)
        yield c
    finally:
        await c.close()
        await admin.execute("DROP DATABASE IF EXISTS air_test WITH (FORCE)")
        await admin.close()

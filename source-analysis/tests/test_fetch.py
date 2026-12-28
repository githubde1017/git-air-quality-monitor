from __future__ import annotations

import csv
import gzip

import httpx
import pytest

from app import fetch
from app.ingest import REQUIRED

KEY = "secret-key-123"


def row(ts: str, site: str) -> dict[str, str | None]:
    return {**{c: "1" for c in REQUIRED}, "siteid": site, "datacreationdate": ts, "so2": None}


def test_months() -> None:
    assert fetch.months("2025-11", "2026-02") == ["2025-11", "2025-12", "2026-01", "2026-02"]
    for a, b in (("2026-13", "2026-14"), ("2026-2", "2026-3"), ("2026-02", "2026-01")):
        with pytest.raises(ValueError):
            fetch.months(a, b)


async def test_pages_until_month_end_and_resume(monkeypatch, tmp_path) -> None:
    monkeypatch.setenv("MOENV_API_KEY", KEY)
    monkeypatch.setattr(fetch, "PAGE", 3)
    data = [row(f"2026-01-31 {h:02d}:00", s) for h in (21, 22, 23) for s in "12"] + [row("2026-02-01 00:00", s) for s in "12"]
    calls: list[int] = []
    flaky = {"left": 1}

    def handler(req: httpx.Request) -> httpx.Response:
        if flaky["left"]:
            flaky["left"] -= 1
            return httpx.Response(503)
        off = int(req.url.params["offset"])
        calls.append(off)
        assert req.url.params["filters"] == "county,EQ,高雄市|datacreationdate,GR,2026-01-01 00:00"
        return httpx.Response(200, json=data[off:off + 3])

    async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as c:
        files = await fetch.fetch("高雄市", "2026-01", "2026-01", tmp_path, c, pause=0)
        with gzip.open(files[0], "rt", encoding="utf-8", newline="") as f:
            got = list(csv.DictReader(f))
        assert len(got) == 6 and calls == [0, 3, 6] and got[0]["so2"] == ""   # 二月的不收，缺值保持空白
        await fetch.fetch("高雄市", "2026-01", "2026-01", tmp_path, c, pause=0)
        assert calls == [0, 3, 6]                                                # 已有檔案就不再抓


async def test_errors_hide_key(monkeypatch, tmp_path) -> None:
    monkeypatch.setenv("MOENV_API_KEY", KEY)
    async with httpx.AsyncClient(transport=httpx.MockTransport(lambda r: httpx.Response(403, text="no"))) as c:
        with pytest.raises(fetch.FetchError) as e:
            await fetch.fetch("高雄市", "2026-01", "2026-01", tmp_path, c, pause=0)
    assert KEY not in str(e.value) and not list(tmp_path.glob("*.gz"))
    monkeypatch.delenv("MOENV_API_KEY")
    with pytest.raises(fetch.FetchError, match="MOENV_API_KEY"):
        await fetch.fetch("高雄市", "2026-01", "2026-01", tmp_path)


async def test_transient_empty_page_is_retried(monkeypatch, tmp_path) -> None:
    """API 偶爾回空陣列：重問就有，不能當成那個月沒資料；一直是空的才算真的沒有。"""
    monkeypatch.setenv("MOENV_API_KEY", KEY)
    data = [row("2026-01-31 21:00", "1")]
    empties = {"left": 1}

    def handler(req: httpx.Request) -> httpx.Response:
        if empties["left"]:
            empties["left"] -= 1
            return httpx.Response(200, json=[])
        return httpx.Response(200, json=data)

    async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as c:
        assert len(await fetch.fetch("新北市", "2026-01", "2026-01", tmp_path, c, pause=0)) == 1
        empties["left"] = 99
        assert await fetch.fetch("臺北市", "2026-01", "2026-01", tmp_path, c, pause=0) == []

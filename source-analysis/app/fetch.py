"""從環境部 API 逐月抓歷史資料，存成原始字串 CSV。需要 MOENV_API_KEY。

API 每天上限 5,000 次、每次最多 1,000 筆。一個縣市 12 站，一個月約 9 次。
"""
from __future__ import annotations

import asyncio
import csv
import gzip
import os
import re
from pathlib import Path

import httpx

from .ingest import REQUIRED

API = "https://data.moenv.gov.tw/api/v2/aqx_p_488"
PAGE = 1000
MAX_PAGES = 100
RETRIES = 4
PARALLEL = 3
EMPTY_RETRIES = 2


class FetchError(RuntimeError):
    pass


def months(start: str, end: str) -> list[str]:
    """'2023-12'、'2024-02' → ['2023-12', '2024-01', '2024-02']。"""
    for v in (start, end):
        if not re.fullmatch(r"\d{4}-(0[1-9]|1[0-2])", v):
            raise ValueError(f"月份格式應為 YYYY-MM：{v}")
    y, m = map(int, start.split("-"))
    out: list[str] = []
    while (cur := f"{y:04d}-{m:02d}") <= end:
        out.append(cur)
        y, m = (y + 1, 1) if m == 12 else (y, m + 1)
    if not out:
        raise ValueError("結束月份早於開始月份")
    return out


def next_month(month: str) -> str:
    y, m = map(int, month.split("-"))
    return f"{y + 1:04d}-01" if m == 12 else f"{y:04d}-{m + 1:02d}"


async def _page(client: httpx.AsyncClient, key: str, county: str, since: str, offset: int, pause: float) -> list[dict[str, str]]:
    params = {
        "format": "JSON", "api_key": key, "limit": PAGE, "offset": offset,
        "sort": "datacreationdate asc,siteid asc",
        "filters": f"county,EQ,{county}|datacreationdate,GR,{since}",
    }
    err = ""
    for i in range(RETRIES):
        try:
            r = await client.get(API, params=params)
            r.raise_for_status()
            body = r.json()
            rows = body if isinstance(body, list) else body.get("records")
            if not isinstance(rows, list):
                raise FetchError("回應中沒有資料陣列")
            return [{str(k).lower(): "" if v is None else str(v) for k, v in row.items()} for row in rows]
        except (httpx.HTTPError, ValueError, FetchError) as e:
            err = str(e).replace(key, "***")   # 錯誤訊息會帶網址，先遮掉 key
            await asyncio.sleep(pause * 2**i)
    raise FetchError(f"{since} 第 {offset} 筆起抓取失敗：{err}")


async def fetch_month(client: httpx.AsyncClient, key: str, county: str, month: str, pause: float = 2.0) -> list[dict[str, str]]:
    a, b = f"{month}-01 00:00", f"{next_month(month)}-01 00:00"
    rows: list[dict[str, str]] = []
    for p in range(MAX_PAGES):
        page = await _page(client, key, county, a, p * PAGE, pause)
        for i in range(EMPTY_RETRIES):   # API 偶爾回空頁 (實測新北市 2023-12)；空的先多問幾次，免得默默少一個月
            if page:
                break
            await asyncio.sleep(pause * 2**i)
            page = await _page(client, key, county, a, p * PAGE, pause)
        rows += [r for r in page if a <= r.get("datacreationdate", "") < b]
        if len(page) < PAGE or page[-1].get("datacreationdate", "") >= b:
            return rows
    raise FetchError(f"{month} 超過 {MAX_PAGES} 頁，請檢查篩選條件")


async def fetch(county: str, start: str, end: str, out_dir: Path, client: httpx.AsyncClient | None = None, pause: float = 2.0) -> list[Path]:
    """每月一個檔，已存在的月份跳過，所以中斷後可以接著抓。"""
    key = os.environ.get("MOENV_API_KEY", "").strip()
    if not key:
        raise FetchError("沒有設定 MOENV_API_KEY，請寫在 source-analysis/.env")
    out_dir.mkdir(parents=True, exist_ok=True)
    own = client is None
    client = client or httpx.AsyncClient(timeout=60)
    gate = asyncio.Semaphore(PARALLEL)

    async def one(month: str) -> Path | None:
        path = out_dir / f"moenv_{county}_{month}.csv.gz"
        if path.exists():
            print(f"{month} 已有檔案，跳過")
            return path
        async with gate:
            rows = await fetch_month(client, key, county, month, pause)
        if not rows:
            print(f"{month} 沒有資料")
            return None
        tmp = path.with_suffix(".tmp")
        with gzip.open(tmp, "wt", encoding="utf-8", newline="") as f:
            w = csv.DictWriter(f, REQUIRED, extrasaction="ignore")
            w.writeheader()
            w.writerows(rows)
        tmp.replace(path)
        print(f"{month} {len(rows)} 筆")
        return path

    try:
        got = await asyncio.gather(*(one(m) for m in months(start, end)), return_exceptions=True)
    finally:
        if own:
            await client.aclose()
    failed = [str(g) for g in got if isinstance(g, BaseException)]
    if failed:   # 已抓到的月份都留著，重跑只補缺的
        raise FetchError(f"{len(failed)} 個月沒抓到，重跑會接著補。第一個原因：{failed[0]}")
    return [g for g in got if isinstance(g, Path)]

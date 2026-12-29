"""指令列：serve（一鍵啟動用）、ingest、analyze、export、fetch、all。"""
from __future__ import annotations

import argparse
import asyncio
import csv
import sys

import uvicorn

from . import config, db, fetch, pipeline


async def _ready() -> None:
    """第一次啟動（或舊版的結果）時匯入資料並分析；已經有結果就直接用。"""
    conn = await db.connect()
    try:
        await db.init_schema(conn)
        if await conn.fetchval("SELECT count(*) FROM cpf_station") == 0:   # 舊版的結果沒有這張表，也要重算
            print("第一次啟動：匯入資料並計算玫瑰圖…")
            await _run(conn, ("ingest", "analyze", "export"))
    finally:
        await conn.close()


async def _run(conn, steps: tuple[str, ...], screened: bool = True) -> None:
    if "ingest" in steps:
        for r in await pipeline.ingest_all(conn, pipeline.source_files()):
            print(f"匯入 {r.file}：{r.unique_rows} 筆，重複 {r.duplicates}，無法辨識 {r.bad_key}")
    if "analyze" in steps:
        print(f"分析完成，run_id = {await pipeline.analyze(conn, screened=screened)}")
    if "export" in steps:
        paths = await pipeline.export(conn)
        print(f"輸出 {len(paths)} 個檔到 out/{paths[0].parent.name if paths else 'roses'}/")


async def _steps(steps: tuple[str, ...], screened: bool) -> None:
    conn = await db.connect()
    try:
        await db.init_schema(conn)
        await _run(conn, steps, screened)
    finally:
        await conn.close()


def main(argv: list[str] | None = None) -> int:
    p = argparse.ArgumentParser(prog="air-source")
    sub = p.add_subparsers(dest="cmd", required=True)
    for name in ("serve", "ingest", "analyze", "export", "all"):
        s = sub.add_parser(name)
        if name in ("analyze", "all"):
            s.add_argument("--no-screen", action="store_true", help="不排除風向異常期間、不分搬家前後；只供比較，輸出到 out/roses-raw/")
    f = sub.add_parser("fetch", help="從環境部 API 抓歷史資料到 data/raw")
    f.add_argument("--county", required=True)
    f.add_argument("--start", required=True, help="YYYY-MM")
    f.add_argument("--end", required=True, help="YYYY-MM")
    a = p.parse_args(argv)
    try:
        if a.cmd == "serve":
            asyncio.run(_ready())
            uvicorn.run("app.api:app", host="0.0.0.0", port=8000, log_level="warning")
        elif a.cmd == "fetch":
            files = asyncio.run(fetch.fetch(a.county, a.start, a.end, config.RAW))
            print(f"共 {len(files)} 個月，接著執行：python -m app.cli all")
        else:
            asyncio.run(_steps(("ingest", "analyze", "export") if a.cmd == "all" else (a.cmd,), not getattr(a, "no_screen", False)))
    except (fetch.FetchError, FileNotFoundError, ValueError, RuntimeError, csv.Error) as e:
        print(f"失敗：{e}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

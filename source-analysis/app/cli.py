"""指令列：serve（一鍵啟動用）、ingest、analyze、export、fetch、all。"""
from __future__ import annotations

import argparse
import asyncio
import csv
import sys

import uvicorn

from . import config, db, fetch, pipeline


async def _ready() -> None:
    """第一次啟動時匯入樣本並分析；已經有結果就直接用。"""
    conn = await db.connect()
    try:
        await db.init_schema(conn)
        if await conn.fetchval("SELECT count(*) FROM cpf_result") == 0:
            print("第一次啟動：匯入資料並計算玫瑰圖…")
            await _run(conn, ("ingest", "analyze", "export"))
    finally:
        await conn.close()


async def _run(conn, steps: tuple[str, ...]) -> None:
    if "ingest" in steps:
        for r in await pipeline.ingest_all(conn, pipeline.source_files()):
            print(f"匯入 {r.file}：{r.unique_rows} 筆，重複 {r.duplicates}，無法辨識 {r.bad_key}")
    if "analyze" in steps:
        print(f"分析完成，run_id = {await pipeline.analyze(conn)}")
    if "export" in steps:
        print(f"輸出 {len(await pipeline.export(conn))} 個檔到 out/roses/")


async def _steps(steps: tuple[str, ...]) -> None:
    conn = await db.connect()
    try:
        await db.init_schema(conn)
        await _run(conn, steps)
    finally:
        await conn.close()


def main(argv: list[str] | None = None) -> int:
    p = argparse.ArgumentParser(prog="air-source")
    sub = p.add_subparsers(dest="cmd", required=True)
    for name in ("serve", "ingest", "analyze", "export", "all"):
        sub.add_parser(name)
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
            asyncio.run(_steps(("ingest", "analyze", "export") if a.cmd == "all" else (a.cmd,)))
    except (fetch.FetchError, FileNotFoundError, ValueError, RuntimeError, csv.Error) as e:
        print(f"失敗：{e}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

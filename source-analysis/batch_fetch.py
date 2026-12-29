"""一次性：分批抓其他縣市的歷史資料。整批共用一個呼叫上限，到了就停，下次接著抓。"""
import asyncio, os, sys
from pathlib import Path
import httpx
from app import fetch

CAP = int(sys.argv[1]); counties = sys.argv[2].split(",")
calls = 0

class Counted(httpx.AsyncClient):
    async def get(self, *a, **k):
        global calls
        if calls >= CAP:
            raise SystemExit(f"到達本批上限 {CAP} 次")
        calls += 1
        return await super().get(*a, **k)

async def main() -> None:
    out = Path("data/raw")
    async with Counted(timeout=60) as client:
        for c in counties:
            files = await fetch.fetch(c, "2020-01", "2021-12", out, client)
            print(f"== {c}：{len(files)} 個月，累計 {calls} 次呼叫", flush=True)
            await asyncio.sleep(3)

try:
    asyncio.run(main())
finally:
    print("calls", calls)

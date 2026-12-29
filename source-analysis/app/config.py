"""路徑與分析參數。門檻都是起始值，不是法規或文獻值。"""
from __future__ import annotations

import os
from dataclasses import asdict, dataclass
from pathlib import Path

ROOT = Path(os.environ.get("APP_ROOT", "/srv"))
DATA = ROOT / "data"
OUT = ROOT / "out"
RESULTS = Path(os.environ.get("RESULTS_DIR", str(ROOT / "results")))
SAMPLE = DATA / "sample"
RAW = DATA / "raw"
EXCLUSIONS = DATA / "wind_exclusions.csv"
SCHEMA_SQL = Path(__file__).resolve().parent.parent / "sql" / "schema.sql"

DATABASE_URL = os.environ.get("DATABASE_URL", "postgresql://air:air-local-only@localhost:5432/air")

SOURCE_TEXT = "環境部環境資料開放平臺 aqx_p_488 空氣品質指標(AQI)(歷史資料)"
DISCLAIMER = "方向提示，不是污染源判定"
TZ = "Asia/Taipei"
MIN_MOVE_KM = 0.1   # 座標一次改變超過 100 公尺就當成搬家；更小的當成座標寫法不同


@dataclass(frozen=True)
class CpfParams:
    percentile: float = 75.0     # 高濃度門檻：該站該季的百分位數
    min_ws: float = 1.0          # m/s，低於此值風向不可靠，不列入
    min_n: int = 30              # 每個風向至少幾小時才給數值
    block_days: int = 5          # 區塊重抽：同一個天氣型態內的小時不當成獨立樣本
    n_boot: int = 1000
    z: float = 2.955             # 16 個風向同時 95%（雙尾 0.05 / 16）
    seed: int = 20261228

    def as_dict(self) -> dict[str, float | int]:
        return asdict(self)

"""公開發布檔的格式。extra="forbid"：多出工廠名稱等任何欄位就失敗。"""
from __future__ import annotations

from datetime import date
from typing import Literal

from pydantic import BaseModel, ConfigDict, Field, model_validator

Pollutant = Literal["pm25", "so2", "no2"]
Season = Literal["all", "spring", "summer", "autumn", "winter"]


class Strict(BaseModel):
    model_config = ConfigDict(extra="forbid")


class RoseSector(Strict):
    sector: int = Field(ge=0, le=15)           # 0 = 北，每格 22.5 度，風的來向
    n: int = Field(ge=0)
    cpf: float | None = Field(default=None, ge=0, le=1)
    ci_low: float | None = Field(default=None, ge=0, le=1)
    ci_high: float | None = Field(default=None, ge=0, le=1)


class Rose(Strict):
    pollutant: Pollutant
    season: Season
    period_start: date                         # 這張圖實際用到的資料；各污染物開始有值的時間不同
    period_end: date
    threshold: float = Field(ge=0)
    sectors: list[RoseSector] = Field(min_length=16, max_length=16)

    @model_validator(mode="after")
    def _ordered(self) -> "Rose":
        if [s.sector for s in self.sectors] != list(range(16)):
            raise ValueError("sectors 必須依 0–15 排列")
        return self


class StationRoseFile(Strict):
    schema_version: Literal[1]
    station_id: str = Field(pattern=r"^moenv:\d+$")
    period_start: date
    period_end: date
    source: str
    disclaimer: Literal["方向提示，不是污染源判定"]
    roses: list[Rose]


class RoseIndex(Strict):
    """目錄：網頁先看這一站有沒有玫瑰圖，沒有就不發請求。"""
    schema_version: Literal[1]
    station_ids: list[str]

from __future__ import annotations

import csv
import gzip
import json
import re
from pathlib import Path

import pandas as pd
import pytest
from pydantic import ValidationError

from app import pipeline
from app.config import DISCLAIMER
from app.ingest import REQUIRED, VALUE_COLS, IngestError, ingest_file, parse
from app.models import RoseIndex, StationRoseFile

MAX_BYTES = 30_000


def write(path: Path, rows: list[dict[str, str]]) -> Path:
    base = {"siteid": "1", "sitename": "甲", "county": "高雄市", "longitude": "120.3", "latitude": "22.6",
            "datacreationdate": "2026-01-01 00:00", **{c: "1" for c in VALUE_COLS}}
    pd.DataFrame([{**base, **r} for r in rows])[REQUIRED].to_csv(path, index=False)
    return path


async def test_ingest_counts_and_rerun(conn, sample, results) -> None:
    keys: set[tuple[str, str]] = set()
    raw = 0
    with gzip.open(sample, "rt", encoding="utf-8", newline="") as f:   # 不經過 app 的程式，自己數一次
        for r in csv.DictReader(f):
            raw += 1
            keys.add((r["siteid"], r["datacreationdate"]))
    rep = await ingest_file(conn, sample)
    first = await conn.fetchval("SELECT count(*) FROM moenv_hourly")
    await ingest_file(conn, sample)
    second = await conn.fetchval("SELECT count(*) FROM moenv_hourly")
    ok = len(keys) == first == second == rep.unique_rows
    results.csv("ingest_check.csv", ["檔案", "原始筆數", "去重後應有", "第一次匯入", "重跑後", "無法辨識", "相符"],
                [[sample.name, raw, len(keys), first, second, rep.bad_key, ok]])
    assert ok and rep.bad_key == 0

    # 接著走完分析與輸出，檢查公開檔
    await pipeline.analyze(conn)
    run = await pipeline.analyze(conn)
    assert await conn.fetch("SELECT DISTINCT run_id FROM cpf_result") == [(run,)]   # 重跑不留舊結果


async def test_published_files(conn, sample, results, tmp_path) -> None:
    await ingest_file(conn, sample)
    await pipeline.analyze(conn)
    paths = await pipeline.export(conn, tmp_path)
    names = {r["name"] for r in await conn.fetch("SELECT name FROM station")}
    info = []
    for p in paths:
        text = p.read_text(encoding="utf-8")
        doc = StationRoseFile.model_validate_json(text)
        # 管制編號：1 個英文字母接 7 碼英數；中文只允許來源與免責文字
        chinese = set(re.findall(r"[\u4e00-\u9fff]+", text)) - set(re.findall(r"[\u4e00-\u9fff]+", doc.source + DISCLAIMER))
        codes = re.findall(r"\b[A-Z]\d{2}[A-Z0-9]\d{4}\b", text)
        info.append({"file": p.name, "bytes": p.stat().st_size, "roses": len(doc.roses), "unexpected_chinese": sorted(chinese), "control_numbers": codes})
        assert p.stat().st_size <= MAX_BYTES and not chinese and not codes
        assert doc.disclaimer == DISCLAIMER and not names & set(re.findall(r"[\u4e00-\u9fff]+", text))
    index = RoseIndex.model_validate_json((tmp_path / "roses" / "index.json").read_text(encoding="utf-8"))
    assert index.station_ids == [p.stem for p in paths] and len(paths) == 13
    results.json("publish_check.json", {"files": len(paths), "max_bytes": max(i["bytes"] for i in info), "limit_bytes": MAX_BYTES, "passed": True, "detail": info})
    # SO₂ 在來源裡 2025/04 才開始有值，圖上的期間要照實際資料寫
    doc = json.loads((tmp_path / "roses" / "58.json").read_text(encoding="utf-8"))
    starts = {r["pollutant"]: r["period_start"] for r in doc["roses"] if r["season"] == "all"}
    assert starts["so2"].startswith("2025-04") and starts["pm25"].startswith("2023-12")


def test_extra_field_is_rejected() -> None:
    base = {"schema_version": 1, "station_id": "moenv:1", "period_start": "2026-01-01", "period_end": "2026-01-02", "source": "x", "disclaimer": DISCLAIMER, "site_since": None, "excluded": [], "roses": []}
    StationRoseFile.model_validate(base)
    for bad in ({"factory": "某工廠"}, {"disclaimer": "已確認污染源"}, {"station_id": "E5600841"}, {"excluded": [{"start": "2026-01-02", "end": "2026-01-01"}]}, {"excluded": [{"start": "2026-01-02", "end": None, "reason": "x"}]}):
        with pytest.raises(ValidationError):
            StationRoseFile.model_validate({**base, **bad})


async def test_missing_never_becomes_zero(conn, sample, results, tmp_path) -> None:
    cases = [("", None), ("-", None), ("nan", None), ("x", None), ("abc", None), ("-99", None), ("-0.5", None), ("inf", None), ("0", 0.0), ("0.0", 0.0), (" 3.5 ", 3.5)]
    path = write(tmp_path / "t.csv", [{"datacreationdate": f"2026-01-01 {i:02d}:00", **{c: raw for c in VALUE_COLS}} for i, (raw, _) in enumerate(cases)])
    await ingest_file(conn, path)
    got = await conn.fetch("SELECT * FROM moenv_hourly ORDER BY ts")
    rows = []
    for (raw, want), rec in zip(cases, got, strict=True):
        vals = [rec[c] for c in VALUE_COLS.values()]
        rows.append(["人工案例", repr(raw), "", want is None, sum(v == 0 for v in vals) if want is None else 0])
        assert all(v == want for v in vals), (raw, vals)
    _, _, rep = parse(sample)
    for col, q in rep.qc.items():
        rows.append([sample.name, col, q["ok"], q["missing"] + q["invalid"], q["zero_from_missing"]])
        assert q["zero_from_missing"] == 0
    results.csv("qc_missing.csv", ["來源", "內容或欄位", "有值筆數", "缺值筆數或應為空值", "缺值變成0的筆數"], rows)


def test_direction_out_of_range_and_bad_rows(tmp_path) -> None:
    path = write(tmp_path / "t.csv", [
        {"winddirec": "361"}, {"datacreationdate": "2026-01-01 01:00", "winddirec": "360"},
        {"datacreationdate": "不是時間"}, {"datacreationdate": "2026-01-01 02:00", "siteid": "nan"},   # 用同站名補編號
        {"datacreationdate": "2026-01-01 02:00", "siteid": "nan", "sitename": "沒看過的站"}])
    _, h, rep = parse(path)
    assert h["wd"].isna().tolist() == [True, False, False] and rep.bad_key == 2 and rep.qc["wd"]["invalid"] == 1
    assert str(h["ts"].iloc[0]) == "2026-01-01 00:00:00+08:00"


def test_duplicate_keeps_most_complete(tmp_path) -> None:
    _, h, rep = parse(write(tmp_path / "t.csv", [{"so2": "5"}, {"so2": ""}, {"so2": ""}]))
    assert rep.duplicates == 2 and h["so2"].tolist() == [5.0]


def test_wrong_columns_stop_import(tmp_path) -> None:
    p = tmp_path / "t.csv"
    p.write_text("siteid,sitename\n1,甲\n", encoding="utf-8")
    with pytest.raises(IngestError, match="缺少欄位"):
        parse(p)

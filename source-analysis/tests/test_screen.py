from __future__ import annotations

import json
from pathlib import Path

import pandas as pd
import pytest

from app import config, pipeline
from app.cpf import analyze_station
from app.ingest import ingest_file
from app.models import StationRoseFile
from app.screen import COLUMNS, ExclusionError, load_periods, screen, site_since

from .independent_cpf import cpf as independent_cpf
from .independent_cpf import read_station

HEAD = ",".join(COLUMNS) + "\n"
A, B = (120.2458, 23.1790), (120.7945, 23.7187)      # 臺南麻豆、南投鹿谷


def hours(n: int, start: str = "2025-01-01") -> pd.Series:
    return pd.Series(pd.date_range(start, periods=n, freq="h", tz=config.TZ))


def frame(places: list[tuple[float, float]]) -> pd.DataFrame:
    lon, lat = zip(*places)
    return pd.DataFrame({"ts": hours(len(places)), "lon": lon, "lat": lat, "ws": 2.0, "wd": 90.0, "pm25": range(len(places)), "so2": 1.0, "no2": 1.0})


def write(path: Path, *rows: str) -> Path:
    path.write_text(HEAD + "".join(r + "\n" for r in rows), encoding="utf-8")
    return path


def test_repo_list_is_valid() -> None:
    periods = load_periods(config.EXCLUSIONS)
    assert sum(len(v) for v in periods.values()) >= 20
    assert periods["moenv:14"][-1].end is None             # 古亭還沒確認恢復，新的月檔進來也要繼續排除


@pytest.mark.parametrize(("rows", "message"), [
    (["moenv:1,甲,2025-01-02 00:00,2025-01-01 00:00,高,x"], "晚於"),
    (["moenv:1,甲,2025/01/02,2025-01-03 00:00,高,x"], "時間要寫成"),
    (["1,甲,2025-01-01 00:00,,高,x"], "測站編號"),
    (["moenv:1,甲,2025-01-01 00:00,,低,x"], "把握"),
    (["moenv:1,甲,2025-01-01 00:00,,高, "], "理由"),
    (["moenv:1,甲,2025-01-01 00:00,,高,x,y"], "欄位數"),
    (["moenv:1,甲,2025-01-01 00:00,,高,x", "moenv:1,甲,2025-02-01 00:00,,高,x"], "重疊"),
])
def test_bad_list_stops(tmp_path, rows: list[str], message: str) -> None:
    with pytest.raises(ExclusionError, match=message):
        load_periods(write(tmp_path / "x.csv", *rows))


def test_missing_list_stops(tmp_path) -> None:
    with pytest.raises(ExclusionError, match="找不到"):
        load_periods(tmp_path / "none.csv")


def test_move_is_detected() -> None:
    near = (A[0] + 0.0005, A[1])                          # 約 51 公尺：座標寫法不同，不算搬家
    none = (float("nan"), float("nan"))
    cases = [([A] * 5, None), ([A, near, A, near], None), ([A, A, B, B], 2), ([A, B, A, A], 2),
             ([A, none, none, B], 3), ([A, none, A, none], None), ([none, A, B], 2), ([A], None)]
    for places, first in cases:
        df = frame(places)
        want = None if first is None else df["ts"][first]
        assert site_since(df["ts"], df["lon"], df["lat"]) == want, places


def test_only_current_site_and_periods_inclusive(tmp_path) -> None:
    df = frame([A] * 100 + [B] * 100)                      # 2025-01-05 04:00 搬到 B
    ps = load_periods(write(tmp_path / "x.csv", "moenv:1,甲,2025-01-02 00:00,2025-01-03 00:00,高,搬家前的不用列",
                            "moenv:1,甲,2025-01-06 00:00,2025-01-06 02:00,高,含頭含尾", "moenv:1,甲,2025-01-09 05:00,,中,還沒恢復"))["moenv:1"]
    s = screen(df, ps)
    assert s.site_since == df["ts"][100] and len(s.df) == 100 and len(s.periods) == 2
    assert s.df.loc[s.df["excluded"], "ts"].dt.strftime("%d %H").tolist() == ["06 00", "06 01", "06 02", "09 05", "09 06", "09 07"]
    r = analyze_station(s.df, config.CpfParams())[("pm25", "all")]
    assert (int(r.n.sum()), r.n_excluded) == (94, 6)


def test_old_database_without_coordinates_stops() -> None:
    with pytest.raises(RuntimeError, match="沒有座標"):
        screen(frame([(float("nan"), float("nan"))] * 3))


async def test_screening_only_touches_listed_stations(conn, sample, results, tmp_path) -> None:
    """高雄樣本：清單沒列的站和不篩時一樣；有列的站（左營）和另一份獨立程式算的一樣。"""
    await ingest_file(conn, sample)
    out: dict[str, dict[str, StationRoseFile]] = {}
    for folder, on in (("roses-raw", False), ("roses", True)):
        await pipeline.analyze(conn, screened=on)
        paths = await pipeline.export(conn, tmp_path)
        assert {p.parent.name for p in paths} == {folder}
        out[folder] = {p.stem: StationRoseFile.model_validate_json(p.read_text(encoding="utf-8")) for p in paths}
    raw, new = out["roses-raw"], out["roses"]
    listed = {k.removeprefix("moenv:") for k in load_periods(config.EXCLUSIONS)}
    rows = []
    for sid in raw:
        hit = sid in listed
        assert (raw[sid].roses == new[sid].roses) is not hit
        assert bool(new[sid].excluded) is hit and not raw[sid].excluded
        n = lambda d: sum(s.n for s in d.roses[0].sectors)
        assert n(raw[sid]) == n(new[sid]) + new[sid].roses[0].n_excluded
        rows.append([sid, hit, n(raw[sid]), n(new[sid]), new[sid].roses[0].n_excluded])
    results.csv("screen_check.csv", ["測站", "在排除清單", "不篩時數", "採用時數", "排除時數"], rows)

    spans = [("2024-08-12 13:00", "2024-09-27 13:00"), ("2025-07-14 16:00", "2025-07-28 11:00")]
    left = {t: v for t, v in read_station(sample, "54").items() if not any(a <= t[:16].replace("/", "-") <= b for a, b in spans)}
    for r in new["54"].roses:
        other = independent_cpf(left, r.pollutant, r.season)
        assert [s.n for s in r.sectors] == [other[s][0] for s in range(16)], (r.pollutant, r.season)


async def test_moved_station_uses_one_place(conn, tmp_path) -> None:
    from .test_pipeline import write as write_moenv
    day = pd.date_range("2025-01-01", periods=400, freq="h").strftime("%Y-%m-%d %H:%M")
    path = write_moenv(tmp_path / "t.csv", [{"datacreationdate": t, "windspeed": "2", "winddirec": "0" if i < 300 else "90",
                                             "longitude": str(A[0] if i < 300 else B[0]), "latitude": str(A[1] if i < 300 else B[1])} for i, t in enumerate(day)])
    await ingest_file(conn, path)
    empty = write(tmp_path / "empty.csv")
    await pipeline.analyze(conn, exclusions=empty)
    doc = await pipeline.station_file(conn, "moenv:1")
    assert doc is not None and str(doc.site_since) == "2025-01-13" and not doc.excluded
    n = [s.n for s in doc.roses[0].sectors]
    assert n[0] == 0 and n[4] == 100
    assert json.loads(doc.model_dump_json())["site_since"] == "2025-01-13"

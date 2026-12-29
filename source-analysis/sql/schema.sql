CREATE EXTENSION IF NOT EXISTS postgis;

CREATE TABLE IF NOT EXISTS station (
  station_id text PRIMARY KEY,          -- 例：moenv:58
  source     text NOT NULL CHECK (source IN ('moenv','cwa','micro')),
  name       text NOT NULL,
  county     text,
  geom       geometry(Point, 4326) NOT NULL
);
CREATE INDEX IF NOT EXISTS station_geom_idx ON station USING gist (geom);

CREATE TABLE IF NOT EXISTS moenv_hourly (
  station_id text NOT NULL REFERENCES station,
  ts         timestamptz NOT NULL,       -- 環境部的發布整點
  pm25 real, pm10 real, so2 real, no2 real, nox real, co real, o3 real,
  ws   real CHECK (ws >= 0),
  wd   real CHECK (wd >= 0 AND wd <= 360),   -- 風的來向
  src_file text NOT NULL,
  lon  double precision,                  -- 這個小時登記的座標；同一編號搬家時會變
  lat  double precision,
  PRIMARY KEY (station_id, ts)
);
-- 舊版建立的資料庫沒有這兩欄；補上後要重新匯入才有值
ALTER TABLE moenv_hourly ADD COLUMN IF NOT EXISTS lon double precision;
ALTER TABLE moenv_hourly ADD COLUMN IF NOT EXISTS lat double precision;

CREATE TABLE IF NOT EXISTS cpf_run (
  run_id       bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  created_at   timestamptz NOT NULL DEFAULT now(),
  params       jsonb NOT NULL
);

-- 這次分析用了每站哪些資料
CREATE TABLE IF NOT EXISTS cpf_station (
  run_id     bigint NOT NULL REFERENCES cpf_run ON DELETE CASCADE,
  station_id text   NOT NULL REFERENCES station,
  site_since date,                        -- 搬到現在位置的日期；沒搬過是 NULL
  excluded   jsonb  NOT NULL,             -- [{"start": "2025-06-27", "end": "2025-12-11"}]，end 是 null 表示還沒恢復
  PRIMARY KEY (run_id, station_id)
);

CREATE TABLE IF NOT EXISTS cpf_result (
  run_id     bigint   NOT NULL REFERENCES cpf_run ON DELETE CASCADE,
  station_id text     NOT NULL REFERENCES station,
  pollutant  text     NOT NULL,
  season     text     NOT NULL,
  sector     smallint NOT NULL CHECK (sector BETWEEN 0 AND 15),  -- 0 = 北
  threshold  real     NOT NULL,
  period_start date   NOT NULL,
  period_end   date   NOT NULL,
  n          integer  NOT NULL,
  n_high     integer  NOT NULL,
  cpf real, ci_low real, ci_high real,     -- 樣本不足時為 NULL
  n_excluded integer NOT NULL DEFAULT 0,   -- 這張圖因風向異常沒採用的小時數（16 列相同）
  PRIMARY KEY (run_id, station_id, pollutant, season, sector)
);
ALTER TABLE cpf_result ADD COLUMN IF NOT EXISTS n_excluded integer NOT NULL DEFAULT 0;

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
  PRIMARY KEY (station_id, ts)
);

CREATE TABLE IF NOT EXISTS cpf_run (
  run_id       bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  created_at   timestamptz NOT NULL DEFAULT now(),
  params       jsonb NOT NULL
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
  PRIMARY KEY (run_id, station_id, pollutant, season, sector)
);

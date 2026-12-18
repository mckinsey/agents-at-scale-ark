CREATE TABLE IF NOT EXISTS query_traces (
  query_uid       TEXT        PRIMARY KEY,
  namespace       TEXT        NOT NULL,
  query_name      TEXT        NOT NULL,
  conversation_id TEXT,
  messages        JSONB       NOT NULL,
  stored_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at      TIMESTAMPTZ NOT NULL
);

CREATE INDEX IF NOT EXISTS query_traces_expires_at_idx ON query_traces (expires_at);

CREATE TABLE mianjing_focus_sessions (
  user_id INTEGER PRIMARY KEY REFERENCES "User"(id) ON DELETE CASCADE ON UPDATE CASCADE,
  revision INTEGER NOT NULL DEFAULT 0 CHECK (revision >= 0),
  mode TEXT NOT NULL DEFAULT 'count-up' CHECK (mode IN ('count-up', 'countdown')),
  minutes INTEGER NOT NULL DEFAULT 25 CHECK (minutes BETWEEN 1 AND 1000000),
  selected_task_id UUID,
  excluded_subtask_ids UUID[] NOT NULL DEFAULT '{}',
  round_id UUID,
  opened_at TIMESTAMPTZ(3),
  running_since TIMESTAMPTZ(3),
  ended_at TIMESTAMPTZ(3),
  elapsed_ms BIGINT NOT NULL DEFAULT 0 CHECK (elapsed_ms BETWEEN 0 AND 9007199254740991),
  task_snapshot JSONB,
  CHECK (
    (round_id IS NULL AND opened_at IS NULL AND running_since IS NULL AND ended_at IS NULL AND
      elapsed_ms = 0 AND task_snapshot IS NULL) OR
    (round_id IS NOT NULL AND opened_at IS NOT NULL AND task_snapshot IS NOT NULL AND
      jsonb_typeof(task_snapshot) = 'object' AND (ended_at IS NULL OR running_since IS NULL))
  )
);

CREATE TABLE mianjing_focus_devices (
  id UUID PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES "User"(id) ON DELETE CASCADE ON UPDATE CASCADE,
  secret_hash TEXT NOT NULL UNIQUE,
  pkce_challenge TEXT UNIQUE,
  created_at TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  expires_at TIMESTAMPTZ(3) NOT NULL
);
CREATE INDEX mianjing_focus_devices_user_id_idx ON mianjing_focus_devices(user_id);

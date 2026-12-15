BEGIN;

CREATE TABLE mianjing_memos (
  id UUID PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES "User"(id) ON DELETE CASCADE ON UPDATE CASCADE,
  content JSONB NOT NULL CHECK (jsonb_typeof(content) = 'object'),
  position INTEGER NOT NULL CHECK (position >= 0),
  created_at TIMESTAMPTZ(3) NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ(3) NOT NULL DEFAULT now(),
  archived_at TIMESTAMPTZ(3)
);

CREATE INDEX mianjing_memos_newest_idx ON mianjing_memos (user_id, archived_at, created_at DESC, id);
CREATE INDEX mianjing_memos_manual_idx ON mianjing_memos (user_id, archived_at, position, id);
CREATE INDEX mianjing_memos_archive_idx ON mianjing_memos (user_id, archived_at DESC, id);

COMMIT;

BEGIN;

CREATE TABLE mianjing_notebooks (
  id UUID PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES "User"(id) ON DELETE CASCADE ON UPDATE CASCADE,
  name TEXT NOT NULL CHECK (char_length(btrim(name)) BETWEEN 1 AND 100),
  cover TEXT NOT NULL DEFAULT 'saturn' CHECK (cover IN ('saturn', 'mars', 'neptune', 'nebula')),
  created_at TIMESTAMPTZ(3) NOT NULL DEFAULT now()
);

CREATE INDEX mianjing_notebooks_owner_order_idx ON mianjing_notebooks (user_id, created_at DESC, id);

CREATE TABLE mianjing_notebook_types (
  id UUID PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES "User"(id) ON DELETE CASCADE ON UPDATE CASCADE,
  name TEXT NOT NULL CHECK (char_length(btrim(name)) BETWEEN 1 AND 100),
  position INTEGER NOT NULL CHECK (position > 0),
  CONSTRAINT mianjing_notebook_types_owner_position_key UNIQUE (user_id, position)
);

CREATE UNIQUE INDEX mianjing_notebook_types_owner_name_key ON mianjing_notebook_types (user_id, lower(name));

CREATE TABLE mianjing_notebook_problems (
  id UUID PRIMARY KEY,
  notebook_id UUID NOT NULL REFERENCES mianjing_notebooks(id) ON DELETE CASCADE ON UPDATE CASCADE,
  type_id UUID REFERENCES mianjing_notebook_types(id) ON DELETE SET NULL ON UPDATE CASCADE,
  title TEXT NOT NULL CHECK (char_length(btrim(title)) BETWEEN 1 AND 100),
  url TEXT NOT NULL,
  position INTEGER NOT NULL CHECK (position > 0),
  practice_count BIGINT NOT NULL DEFAULT 0 CHECK (practice_count BETWEEN 0 AND 9007199254740991),
  mastery TEXT CHECK (mastery IN ('poor', 'fair', 'good')),
  CONSTRAINT mianjing_notebook_problems_book_position_key UNIQUE (notebook_id, position)
);

CREATE INDEX mianjing_notebook_problems_type_id_idx ON mianjing_notebook_problems (type_id);

CREATE TABLE mianjing_focus_tasks (
  id UUID PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES "User"(id) ON DELETE CASCADE ON UPDATE CASCADE,
  title TEXT NOT NULL CHECK (char_length(btrim(title)) BETWEEN 1 AND 100),
  created_at TIMESTAMPTZ(3) NOT NULL DEFAULT now(),
  completed_at TIMESTAMPTZ(3)
);

CREATE INDEX mianjing_focus_tasks_owner_order_idx ON mianjing_focus_tasks (user_id, created_at DESC, id);

CREATE TABLE mianjing_focus_records (
  id UUID PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES "User"(id) ON DELETE CASCADE ON UPDATE CASCADE,
  task_id UUID REFERENCES mianjing_focus_tasks(id) ON DELETE SET NULL ON UPDATE CASCADE,
  task_title TEXT CHECK (char_length(btrim(task_title)) BETWEEN 1 AND 100),
  started_at TIMESTAMPTZ(3) NOT NULL,
  ended_at TIMESTAMPTZ(3) NOT NULL,
  elapsed_ms BIGINT NOT NULL CHECK (elapsed_ms BETWEEN 1000 AND 9007199254740991),
  mode TEXT NOT NULL CHECK (mode IN ('count-up', 'countdown')),
  reward_code TEXT NOT NULL CHECK (reward_code IN ('none', 'half_regular', 'regular', 'silver', 'gold')),
  deleted_at TIMESTAMPTZ(3),
  CHECK (ended_at >= started_at),
  CHECK (task_id IS NULL OR task_title IS NOT NULL),
  CHECK (reward_code <> 'none' OR mode = 'countdown')
);

CREATE INDEX mianjing_focus_records_owner_order_idx ON mianjing_focus_records (user_id, ended_at DESC, id);
CREATE INDEX mianjing_focus_records_task_id_idx ON mianjing_focus_records (task_id);

COMMIT;

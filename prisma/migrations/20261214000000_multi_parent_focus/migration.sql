ALTER TABLE mianjing_focus_sessions
  ADD COLUMN selection_mode TEXT NOT NULL DEFAULT 'single' CHECK (selection_mode IN ('single', 'multi')),
  ADD COLUMN selected_parent_ids UUID[] NOT NULL DEFAULT '{}',
  ADD COLUMN multi_excluded_subtask_ids UUID[] NOT NULL DEFAULT '{}';

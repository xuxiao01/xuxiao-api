ALTER TABLE "mianjing_focus_tasks"
ADD COLUMN "parent_id" UUID,
ADD CONSTRAINT "mianjing_focus_tasks_parent_id_fkey"
  FOREIGN KEY ("parent_id") REFERENCES "mianjing_focus_tasks" ("id") ON DELETE RESTRICT ON UPDATE CASCADE,
ADD CONSTRAINT "mianjing_focus_tasks_parent_check" CHECK ("parent_id" <> "id");

CREATE INDEX "mianjing_focus_tasks_parent_id_idx" ON "mianjing_focus_tasks" ("parent_id");

ALTER TABLE "mianjing_focus_records"
ADD COLUMN "parent_task" JSONB,
ADD CONSTRAINT "mianjing_focus_records_parent_task_check" CHECK (jsonb_typeof("parent_task") = 'object');

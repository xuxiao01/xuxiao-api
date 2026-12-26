ALTER TABLE "mianjing_focus_tasks" ADD COLUMN "attribution_note" TEXT;
CREATE TABLE "mianjing_thread_links" (
  "user_id" INTEGER NOT NULL,
  "thread" TEXT NOT NULL,
  "task_id" UUID NOT NULL REFERENCES "mianjing_focus_tasks"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  PRIMARY KEY ("user_id", "thread")
);
CREATE INDEX "mianjing_thread_links_task_id_idx" ON "mianjing_thread_links"("task_id");

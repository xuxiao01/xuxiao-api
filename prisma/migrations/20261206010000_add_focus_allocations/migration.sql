ALTER TABLE "mianjing_focus_records"
ADD COLUMN "allocations" JSONB,
ADD CONSTRAINT "mianjing_focus_records_allocations_check" CHECK (
    "allocations" IS NULL OR (
        jsonb_typeof("allocations") = 'array' AND "task_id" IS NULL AND "task_title" IS NULL
    )
);

BEGIN;
SET LOCAL lock_timeout = '5s';

-- AlterTable
ALTER TABLE "mianjing_focus_records" ADD COLUMN     "corrected" BOOLEAN NOT NULL DEFAULT false;

-- AlterTable
ALTER TABLE "mianjing_focus_sessions" ADD COLUMN     "spans" JSONB;

-- AlterTable
ALTER TABLE "mianjing_focus_devices" ADD COLUMN     "ai_grant" UUID;

-- CreateTable
CREATE TABLE "mianjing_ai_configs" (
    "id" UUID NOT NULL,
    "user_id" INTEGER NOT NULL,
    "name" TEXT NOT NULL,
    "base_url" TEXT NOT NULL,
    "model" TEXT NOT NULL,
    "enabled" BOOLEAN NOT NULL,
    "approved" BOOLEAN NOT NULL,
    "priority" INTEGER NOT NULL,
    "secret" TEXT NOT NULL,
    "last4" TEXT NOT NULL,
    "version" INTEGER NOT NULL DEFAULT 1,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "mianjing_ai_configs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "mianjing_focus_attribution_jobs" (
    "id" UUID NOT NULL,
    "user_id" INTEGER NOT NULL,
    "device_id" UUID NOT NULL,
    "round_id" UUID NOT NULL,
    "request_id" UUID NOT NULL,
    "revision" INTEGER NOT NULL,
    "grant" UUID NOT NULL,
    "status" TEXT NOT NULL,
    "ticket" UUID,
    "snapshot" JSONB NOT NULL,
    "result" JSONB,
    "expires_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "mianjing_focus_attribution_jobs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "mianjing_focus_project_links" (
    "user_id" INTEGER NOT NULL,
    "project_ref" TEXT NOT NULL,
    "task_id" UUID NOT NULL,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "mianjing_focus_project_links_pkey" PRIMARY KEY ("user_id","project_ref")
);

-- CreateIndex
CREATE INDEX "mianjing_ai_configs_user_id_priority_idx" ON "mianjing_ai_configs"("user_id", "priority");

-- CreateIndex
CREATE UNIQUE INDEX "mianjing_focus_attribution_jobs_round_id_key" ON "mianjing_focus_attribution_jobs"("round_id");

-- CreateIndex
CREATE INDEX "mianjing_focus_attribution_jobs_expires_at_idx" ON "mianjing_focus_attribution_jobs"("expires_at");

-- CreateIndex
CREATE UNIQUE INDEX "mianjing_focus_attribution_jobs_user_id_request_id_key" ON "mianjing_focus_attribution_jobs"("user_id", "request_id");

-- AddForeignKey
ALTER TABLE "mianjing_ai_configs" ADD CONSTRAINT "mianjing_ai_configs_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "mianjing_focus_attribution_jobs" ADD CONSTRAINT "mianjing_focus_attribution_jobs_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "mianjing_focus_attribution_jobs" ADD CONSTRAINT "mianjing_focus_attribution_jobs_device_id_fkey" FOREIGN KEY ("device_id") REFERENCES "mianjing_focus_devices"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "mianjing_focus_project_links" ADD CONSTRAINT "mianjing_focus_project_links_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "mianjing_focus_project_links" ADD CONSTRAINT "mianjing_focus_project_links_task_id_fkey" FOREIGN KEY ("task_id") REFERENCES "mianjing_focus_tasks"("id") ON DELETE CASCADE ON UPDATE CASCADE;

COMMIT;

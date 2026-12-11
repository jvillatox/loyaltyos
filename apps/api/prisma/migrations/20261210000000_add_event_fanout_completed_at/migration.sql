-- Phase 3e: post-commit fan-out. `fanoutCompletedAt` is the completion marker the
-- recovery sweep keys off (set atomically with the fan-out writes). Purely additive
-- — no data migration, no rollback surface.

-- AlterTable
ALTER TABLE "Event" ADD COLUMN "fanoutCompletedAt" TIMESTAMP(3);

-- CreateIndex
CREATE INDEX "Event_processed_fanoutCompletedAt_idx" ON "Event"("processed", "fanoutCompletedAt");

-- Phase 3e: concurrency safety for the fan-out worker. With
-- FANOUT_WORKER_CONCURRENCY > 1, two fan-out jobs for the same member can race on
-- tier evaluation (check-then-act in TiersService.evaluateMember) and both insert
-- an active MemberTier. This partial unique index enforces at most one active
-- (non-downgraded) tier per member: the losing insert fails with a unique
-- violation (Prisma P2002), the job's transaction rolls back (including the
-- `Event.fanoutCompletedAt` marker), and BullMQ retries it to convergence — the
-- now-present tier makes the retry a no-op. Purely additive; a member may still
-- accumulate downgraded rows in `downgradedAt` history.

-- CreateIndex
CREATE UNIQUE INDEX "MemberTier_memberId_active_key"
  ON "MemberTier"("memberId")
  WHERE "downgradedAt" IS NULL;

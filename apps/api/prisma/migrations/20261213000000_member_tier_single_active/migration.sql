-- Phase 3e: concurrency safety for the fan-out worker. With
-- FANOUT_WORKER_CONCURRENCY > 1, two fan-out jobs for the same member can race on
-- tier evaluation (check-then-act in TiersService.evaluateMember) and both insert
-- an active MemberTier. This partial unique index enforces at most one active
-- (non-downgraded) tier per member: the losing insert fails with a unique
-- violation (Prisma P2002), the job's transaction rolls back (including the
-- `Event.fanoutCompletedAt` marker), and BullMQ retries it to convergence — the
-- now-present tier makes the retry a no-op. Purely additive; a member may still
-- accumulate downgraded rows in `downgradedAt` history.

-- v1.10.0 ran tier evaluation fire-and-forget and in parallel, with no
-- uniqueness guard, so an existing install may already hold members with more
-- than one active (`downgradedAt` IS NULL) MemberTier — exactly the race the
-- index below prevents. A single duplicate makes CREATE UNIQUE INDEX fail and
-- aborts the whole migration, so resolve them first. Per member, keep one active
-- tier deterministically — highest tier rank, then the most recent `upgradedAt`,
-- then the lowest id — and mark the rest `downgradedAt = now()`. Idempotent:
-- members without duplicates are untouched, and re-running downgrades zero rows.
-- The count of corrected rows is surfaced via RAISE NOTICE (prisma migrate deploy
-- takes no parameters) and repeated in the CHANGELOG upgrade notes.

DO $$
DECLARE
  corrected int;
BEGIN
  WITH ranked AS (
    SELECT
      mt."id",
      row_number() OVER (
        PARTITION BY mt."memberId"
        ORDER BY t."rank" DESC NULLS LAST, mt."upgradedAt" DESC, mt."id" ASC
      ) AS rn
    FROM "MemberTier" mt
    -- LEFT JOIN so an unmatched tier reference (rank NULL) sorts last and is
    -- downgraded first, guaranteeing the index below can always be created.
    -- Cross on t."id" only: it is unique, and v1.10.0 bases can have MemberTier
    -- and Tier with different organizationId backfill states (one NULL, the other
    -- not). An organizationId condition here would fail the join, leave rank
    -- NULL, and wrongly keep the lowest tier.
    LEFT JOIN "Tier" t
      ON t."id" = mt."tierId"
    WHERE mt."downgradedAt" IS NULL
  )
  UPDATE "MemberTier" mt
     SET "downgradedAt" = now()
   WHERE mt."id" IN (SELECT "id" FROM ranked WHERE rn > 1);

  GET DIAGNOSTICS corrected = ROW_COUNT;
  RAISE NOTICE 'member_tier_single_active: downgraded % duplicate active MemberTier rows', corrected;
END $$;

-- CreateIndex
CREATE UNIQUE INDEX "MemberTier_memberId_active_key"
  ON "MemberTier"("memberId")
  WHERE "downgradedAt" IS NULL;

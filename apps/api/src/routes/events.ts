import { CampaignsService } from "@loyaltyos/campaigns";
import { deriveOrganizationId, PointsService } from "@loyaltyos/core";
import type { Prisma } from "@loyaltyos/db";
import { runAfterCommit } from "@loyaltyos/tenancy";
import type { FastifyInstance } from "fastify";
import { z } from "zod";

import { prisma } from "../db.js";
import { adaptPointsMetrics, getBusinessMetrics } from "../lib/business-metrics.js";
import { enqueueEventFanout } from "../lib/event-fanout.js";

const pointsMetrics = adaptPointsMetrics(getBusinessMetrics());
const points = new PointsService(prisma, pointsMetrics);
const campaigns = new CampaignsService(prisma, points);

const eventSchema = z.object({
  type: z.string().min(1),
  memberId: z.string().optional(),
  payload: z.record(z.unknown()).optional(),
});

export function eventsRoutes(app: FastifyInstance, _opts: unknown, done: () => void): void {
  app.post(
    "/events",
    { config: { rateLimit: { max: 60, timeWindow: "1 minute" } } },
    async (request, reply) => {
      const idempotencyKey = request.headers["idempotency-key"] as string;
      if (!idempotencyKey) {
        return reply.status(400).send({
          error: { code: "MISSING_HEADER", message: "Idempotency-Key header is required" },
        });
      }

      const body = eventSchema.parse(request.body);
      const programId = request.programId;

      // Deduplicate the event (scoped to this program).
      const existing = await prisma.event.findUnique({
        where: { programId_idempotencyKey: { programId, idempotencyKey } },
      });
      if (existing) {
        return reply.send({ data: existing, idempotent: true });
      }

      // A member id must belong to this program before we process an event for
      // it; otherwise a foreign memberId would let one tenant earn for another.
      if (body.memberId) {
        const member = await prisma.member.findFirst({
          where: { id: body.memberId, programId },
        });
        if (!member) {
          return reply
            .status(404)
            .send({ error: { code: "NOT_FOUND", message: "Member not found" } });
        }
      }

      const organizationId = await deriveOrganizationId(prisma, programId);
      const event = await prisma.event.create({
        data: {
          programId,
          organizationId,
          type: body.type,
          memberId: body.memberId,
          payload: body.payload as Prisma.InputJsonValue,
          idempotencyKey,
          processed: false,
        },
      });

      // If the event is for a member and represents points-earning activity,
      // process it through the points engine
      if (body.memberId) {
        // Enqueue the post-commit fan-out for every member event. The worker
        // always refreshes lastActiveAt, and only evaluates tier/badge/notification
        // for the event types that need them. Enqueued after commit (discarded on
        // rollback); the sweep recovers a lost enqueue.
        const enqueueFanout = (
          pointsEarned: number,
          balanceAfter: number,
          transactionId?: string,
        ): void => {
          runAfterCommit(() =>
            enqueueEventFanout({
              eventId: event.id,
              programId,
              organizationId,
              pointsEarned,
              balanceAfter,
              transactionId,
            }).catch((err: unknown) => {
              console.error("[Fanout] Enqueue failed:", err);
            }),
          );
        };

        try {
          // For "purchase" events, earn points
          if (body.type === "purchase") {
            const amount =
              body.payload && typeof body.payload === "object" && "amount" in body.payload
                ? Number((body.payload as Record<string, number>).amount)
                : 0;

            if (amount > 0) {
              const result = await points.earn({
                memberId: body.memberId,
                programId: programId,
                amount,
                source: `event:${body.type}`,
                idempotencyKey: `${idempotencyKey}-earn`,
                metadata: body.payload,
              });

              // Evaluate and apply eligible campaigns
              const evaluation = await campaigns.evaluateForEvent({
                type: body.type,
                memberId: body.memberId,
                programId: programId,
                amount,
                payload: body.payload,
              });

              const appliedCampaigns: unknown[] = [];
              for (const campaign of evaluation.applicable) {
                try {
                  const appResult = await campaigns.applyCampaign(
                    campaign.id,
                    {
                      type: body.type,
                      memberId: body.memberId,
                      programId: programId,
                      amount,
                      payload: body.payload,
                    },
                    `${idempotencyKey}-campaign-${campaign.id}`,
                  );
                  appliedCampaigns.push(appResult);
                } catch (err) {
                  request.log.warn({ err, campaignId: campaign.id }, "Failed to apply campaign");
                }
              }

              await prisma.event.update({
                where: { id: event.id },
                data: {
                  processed: true,
                  processedAt: new Date(),
                },
              });

              enqueueFanout(result.amount, result.balanceAfter, result.transactionId);

              return reply.status(201).send({
                data: { event, earnResult: result, appliedCampaigns },
              });
            }
          }

          // For "registration" events, grant sign-up bonus
          if (body.type === "registration") {
            const bonus = 500; // Default signup bonus
            const result = await points.earn({
              memberId: body.memberId,
              programId: programId,
              amount: bonus,
              source: "signup_bonus",
              idempotencyKey: `${idempotencyKey}-bonus`,
            });

            await prisma.event.update({
              where: { id: event.id },
              data: { processed: true, processedAt: new Date() },
            });

            enqueueFanout(result.amount, result.balanceAfter);

            return reply.status(201).send({ data: { event, earnResult: result } });
          }
        } catch (err) {
          await prisma.event.update({
            where: { id: event.id },
            data: { error: String(err) },
          });
          throw err;
        }

        // Any other member event (not purchase/registration): refresh lastActiveAt
        // only — no tier/badge/notification.
        enqueueFanout(0, 0);
      }

      return reply.status(201).send({ data: event });
    },
  );

  done();
}

import { collectDefaultMetrics, Counter, Gauge, Histogram, Registry } from "prom-client";

export interface MetricsRegistry {
  registry: Registry;
  httpRequestCounter: Counter;
  httpRequestDuration: Histogram;
  httpErrorCounter: Counter;
  bullmqQueueDepth: Gauge;
  bullmqJobDuration: Histogram;
  bullmqJobCounter: Counter;
}

export function createMetricsRegistry(): Registry {
  return new Registry();
}

export function createHttpMetrics(registry: Registry) {
  const labels = ["method", "route", "status_code"] as const;

  const httpRequestCounter = new Counter({
    name: "http_requests_total",
    help: "Total number of HTTP requests",
    labelNames: labels as unknown as string[],
    registers: [registry],
  });

  const httpRequestDuration = new Histogram({
    name: "http_request_duration_seconds",
    help: "HTTP request duration in seconds",
    labelNames: labels as unknown as string[],
    buckets: [0.01, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10],
    registers: [registry],
  });

  const httpErrorCounter = new Counter({
    name: "http_errors_total",
    help: "Total number of HTTP errors (5xx responses)",
    labelNames: ["method", "route"] as unknown as string[],
    registers: [registry],
  });

  return { httpRequestCounter, httpRequestDuration, httpErrorCounter };
}

export function createBullMQMetrics(registry: Registry) {
  const labels = ["queue"] as const;

  const bullmqQueueDepth = new Gauge({
    name: "bullmq_queue_depth",
    help: "Number of jobs waiting in the queue",
    labelNames: labels as unknown as string[],
    registers: [registry],
  });

  const bullmqJobDuration = new Histogram({
    name: "bullmq_job_duration_seconds",
    help: "Job processing duration in seconds",
    labelNames: labels as unknown as string[],
    buckets: [0.1, 0.5, 1, 2.5, 5, 10, 30, 60, 300],
    registers: [registry],
  });

  const bullmqJobCounter = new Counter({
    name: "bullmq_jobs_total",
    help: "Total number of jobs processed",
    labelNames: ["queue", "status"] as unknown as string[],
    registers: [registry],
  });

  return { bullmqQueueDepth, bullmqJobDuration, bullmqJobCounter };
}

export interface BusinessMetrics {
  // Points
  pointsEarnedTotal: Counter;
  pointsRedeemedTotal: Counter;
  pointsReversedTotal: Counter;
  pointsAdjustedTotal: Counter;
  pointsExpiredTotal: Counter;
  pointsBalance: Gauge;
  insufficientBalanceTotal: Counter;
  // Coupons
  couponsRedeemedTotal: Counter;
  couponsCreatedTotal: Counter;
  couponsDiscountAmount: Histogram;
  // Coalition
  coalitionOperationsTotal: Counter;
  coalitionCircuitBreakerState: Gauge;
  // Members
  activeMembersTotal: Gauge;
  // Gift Cards
  giftCardsGeneratedTotal: Counter;
  giftCardsRedeemedTotal: Counter;
  giftCardsRedeemedAmount: Counter;
  giftCardsOutstandingBalance: Gauge;
  // Tenancy
  tenantMissingContextTotal: Counter;
  sweepOrgFailureTotal: Counter;
  sweepLegacyProgramTotal: Counter;
  // Fan-out
  fanoutEnqueueFailureTotal: Counter;
  fanoutEarnTransactionMissingTotal: Counter;
  // Failure guards
  databaseUnavailableTotal: Counter;
  afterCommitFailureTotal: Counter;
  unhandledRejectionTotal: Counter;
  // Security
  rateLimitDisabled: Gauge;
}

export function createBusinessMetrics(registry: Registry): BusinessMetrics {
  const pointsEarnedTotal = new Counter({
    name: "loyaltyos_points_earned_total",
    help: "Total number of points earned",
    labelNames: ["program_id", "idempotent"] as unknown as string[],
    registers: [registry],
  });

  const pointsRedeemedTotal = new Counter({
    name: "loyaltyos_points_redeemed_total",
    help: "Total number of points redeemed",
    labelNames: ["program_id"] as unknown as string[],
    registers: [registry],
  });

  const pointsReversedTotal = new Counter({
    name: "loyaltyos_points_reversed_total",
    help: "Total number of point reversals",
    labelNames: ["program_id", "original_type"] as unknown as string[],
    registers: [registry],
  });

  const pointsAdjustedTotal = new Counter({
    name: "loyaltyos_points_adjusted_total",
    help: "Total number of admin point adjustments",
    labelNames: ["program_id"] as unknown as string[],
    registers: [registry],
  });

  const pointsExpiredTotal = new Counter({
    name: "loyaltyos_points_expired_total",
    help: "Total number of expired point transactions",
    labelNames: ["program_id"] as unknown as string[],
    registers: [registry],
  });

  const pointsBalance = new Gauge({
    name: "loyaltyos_points_balance",
    help: "Current points balance per program",
    labelNames: ["program_id"] as unknown as string[],
    registers: [registry],
  });

  const insufficientBalanceTotal = new Counter({
    name: "loyaltyos_insufficient_balance_total",
    help: "Number of failed redeem attempts due to insufficient balance",
    labelNames: ["program_id"] as unknown as string[],
    registers: [registry],
  });

  const couponsRedeemedTotal = new Counter({
    name: "loyaltyos_coupons_redeemed_total",
    help: "Total number of coupon redemptions",
    labelNames: ["program_id"] as unknown as string[],
    registers: [registry],
  });

  const couponsCreatedTotal = new Counter({
    name: "loyaltyos_coupons_created_total",
    help: "Total number of coupons created",
    labelNames: ["program_id"] as unknown as string[],
    registers: [registry],
  });

  const couponsDiscountAmount = new Histogram({
    name: "loyaltyos_coupons_discount_amount",
    help: "Distribution of coupon discount amounts",
    labelNames: ["program_id"] as unknown as string[],
    buckets: [1, 5, 10, 25, 50, 100, 250, 500],
    registers: [registry],
  });

  const coalitionOperationsTotal = new Counter({
    name: "loyaltyos_coalition_operations_total",
    help: "Total number of coalition operations",
    labelNames: ["provider", "operation", "status"] as unknown as string[],
    registers: [registry],
  });

  const coalitionCircuitBreakerState = new Gauge({
    name: "loyaltyos_coalition_circuit_breaker_state",
    help: "Circuit breaker state per coalition adapter (0=closed, 1=half-open, 2=open)",
    labelNames: ["adapter"] as unknown as string[],
    registers: [registry],
  });

  const activeMembersTotal = new Gauge({
    name: "loyaltyos_active_members_total",
    help: "Number of active members per program",
    labelNames: ["program_id"] as unknown as string[],
    registers: [registry],
  });

  const giftCardsGeneratedTotal = new Counter({
    name: "loyaltyos_giftcards_generated_total",
    help: "Total number of gift cards generated",
    labelNames: ["program_id", "currency"] as unknown as string[],
    registers: [registry],
  });

  const giftCardsRedeemedTotal = new Counter({
    name: "loyaltyos_giftcards_redeemed_total",
    help: "Total number of gift card redemption transactions",
    labelNames: ["program_id", "currency"] as unknown as string[],
    registers: [registry],
  });

  const giftCardsRedeemedAmount = new Counter({
    name: "loyaltyos_giftcards_redeemed_amount",
    help: "Total amount redeemed from gift cards",
    labelNames: ["program_id", "currency"] as unknown as string[],
    registers: [registry],
  });

  const giftCardsOutstandingBalance = new Gauge({
    name: "loyaltyos_giftcards_outstanding_balance",
    help: "Total outstanding gift card balance (liability)",
    labelNames: ["program_id", "currency"] as unknown as string[],
    registers: [registry],
  });

  const tenantMissingContextTotal = new Counter({
    name: "loyaltyos_tenant_missing_context_total",
    help: "Number of tenant-scoped queries that ran without a tenant context (TENANCY_RLS=audit)",
    labelNames: ["model"] as unknown as string[],
    registers: [registry],
  });

  const sweepOrgFailureTotal = new Counter({
    name: "loyaltyos_sweep_org_failure_total",
    help: "Number of background sweeps that failed for a given organization (one org's failure is isolated from the others)",
    labelNames: ["organization_id"] as unknown as string[],
    registers: [registry],
  });

  const sweepLegacyProgramTotal = new Counter({
    name: "loyaltyos_sweep_legacy_program_total",
    help: "Number of background sweep passes over a program whose organizationId is still NULL (processed only under TENANCY_RLS=off)",
    labelNames: ["program_id"] as unknown as string[],
    registers: [registry],
  });

  const fanoutEnqueueFailureTotal = new Counter({
    name: "loyaltyos_fanout_enqueue_failure_total",
    help: "Number of post-commit event fan-out jobs that failed to enqueue",
    labelNames: ["program_id"] as unknown as string[],
    registers: [registry],
  });

  const fanoutEarnTransactionMissingTotal = new Counter({
    name: "loyaltyos_fanout_earn_transaction_missing_total",
    help: "Number of fan-out runs that skipped the earn/registration notification because the event's PointTransaction could not be resolved",
    labelNames: ["program_id", "event_type"] as unknown as string[],
    registers: [registry],
  });

  const databaseUnavailableTotal = new Counter({
    name: "loyaltyos_database_unavailable_total",
    help: "Number of requests that failed because the connection pool was exhausted (Prisma P2024/P2028), mapped to 503",
    labelNames: ["code"] as unknown as string[],
    registers: [registry],
  });

  const afterCommitFailureTotal = new Counter({
    name: "loyaltyos_after_commit_failure_total",
    help: "Number of post-commit (after-commit) tasks that rejected",
    labelNames: ["context"] as unknown as string[],
    registers: [registry],
  });

  const unhandledRejectionTotal = new Counter({
    name: "loyaltyos_unhandled_rejection_total",
    help: "Number of unhandled promise rejections and uncaught exceptions observed by the process guard",
    labelNames: ["kind"] as unknown as string[],
    registers: [registry],
  });

  const rateLimitDisabled = new Gauge({
    name: "loyaltyos_rate_limit_disabled",
    help: "1 when RATE_LIMIT_DISABLED is active (the global rate limit is bypassed; auth route limits remain enforced)",
    registers: [registry],
  });

  return {
    pointsEarnedTotal,
    pointsRedeemedTotal,
    pointsReversedTotal,
    pointsAdjustedTotal,
    pointsExpiredTotal,
    pointsBalance,
    insufficientBalanceTotal,
    couponsRedeemedTotal,
    couponsCreatedTotal,
    couponsDiscountAmount,
    coalitionOperationsTotal,
    coalitionCircuitBreakerState,
    activeMembersTotal,
    giftCardsGeneratedTotal,
    giftCardsRedeemedTotal,
    giftCardsRedeemedAmount,
    giftCardsOutstandingBalance,
    tenantMissingContextTotal,
    sweepOrgFailureTotal,
    sweepLegacyProgramTotal,
    fanoutEnqueueFailureTotal,
    fanoutEarnTransactionMissingTotal,
    databaseUnavailableTotal,
    afterCommitFailureTotal,
    unhandledRejectionTotal,
    rateLimitDisabled,
  };
}

export function setupDefaultMetrics(registry: Registry, serviceName: string): Registry {
  registry.setDefaultLabels({ service_name: serviceName });
  collectDefaultMetrics({ register: registry, prefix: "nodejs_" });
  return registry;
}

export function getMetricsContentType(): string {
  return Registry.PROMETHEUS_CONTENT_TYPE;
}

export async function getMetricsPayload(registry: Registry): Promise<string> {
  return registry.metrics();
}

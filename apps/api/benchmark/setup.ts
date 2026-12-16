// Benchmark data setup (docs/design/tenancy.md §6). Prepares the dev database for
// the fan-out benchmark: replaces the seeded dev API key with a non-default
// benchmark key (the production boot guard refuses to start while "dev-key" is
// active), tops the member count up to 50 round-robin rows, and writes
// members.json for apps/api/benchmark/events.js.
//
// Run (after `pnpm db:seed`):
//   DATABASE_URL=postgresql://loyaltyos:loyaltyos_dev@localhost:5432/loyaltyos_dev \
//     pnpm tsx benchmark/setup.ts
import { writeFileSync } from "node:fs";

import { createPrismaClient } from "@loyaltyos/db";

import { apiKeyPrefix, hashToken } from "../src/lib/personal-access-token.js";

const url = process.env.DATABASE_URL;
if (!url) throw new Error("DATABASE_URL is required");

const prisma = createPrismaClient({ connectionString: url });

const PROGRAM = "prog_dev";
const BENCH_KEY = "bench-key";
// Number of round-robin member ids to write to members.json (and ensure exist).
// The DB keeps every member ever created; members.json holds the first N by id,
// so a run can target a small "hot members" set (50) or a realistic set (5000)
// without deleting rows.
const TARGET_MEMBERS = Number(process.env.TARGET_MEMBERS ?? 50);

async function main(): Promise<void> {
  const program = await prisma.program.findUniqueOrThrow({ where: { id: PROGRAM } });
  const orgId = program.organizationId;
  if (!orgId) throw new Error(`Program ${PROGRAM} has no organizationId`);

  // Replace the well-known dev key with a benchmark key (production boot guard).
  await prisma.apiKey.deleteMany({ where: { keyHash: hashToken("dev-key") } });
  await prisma.apiKey.upsert({
    where: { keyHash: hashToken(BENCH_KEY) },
    update: { isActive: true },
    create: {
      keyHash: hashToken(BENCH_KEY),
      prefix: apiKeyPrefix(BENCH_KEY),
      name: "Benchmark Key",
      scope: "SERVER",
      programId: PROGRAM,
      isActive: true,
    },
  });

  const existing = await prisma.member.count({ where: { programId: PROGRAM } });
  for (let i = existing; i < TARGET_MEMBERS; i++) {
    const member = await prisma.member.create({
      data: {
        programId: PROGRAM,
        organizationId: orgId,
        email: `bench-${i}@example.com`,
        firstName: `Bench ${i}`,
        locale: "es-MX",
        tags: [],
      },
    });
    await prisma.pointAccount.create({
      data: {
        memberId: member.id,
        programId: PROGRAM,
        organizationId: orgId,
        balance: 0,
        pendingBalance: 0,
        totalEarned: 0,
        totalRedeemed: 0,
      },
    });
  }

  const members = await prisma.member.findMany({
    where: { programId: PROGRAM },
    select: { id: true },
    orderBy: { id: "asc" },
    take: TARGET_MEMBERS,
  });
  writeFileSync(
    new URL("./members.json", import.meta.url),
    JSON.stringify(members.map((m) => m.id)),
  );
  console.log(`members: ${members.length}, apiKey: ${BENCH_KEY}, program: ${PROGRAM}`);
}

void main().finally(() => prisma.$disconnect());

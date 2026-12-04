import { createPrismaClient } from "@loyaltyos/db";

import { generateApiKey } from "./lib/personal-access-token.js";

/**
 * Manage API keys (SERVER/CLIENT) from the command line.
 *
 *   pnpm --filter @loyaltyos/api admin:apikey:create \
 *     --program prog_dev --name "Widget" --scope CLIENT
 *   pnpm --filter @loyaltyos/api admin:apikey:list --program prog_dev
 *   pnpm --filter @loyaltyos/api admin:apikey:rotate --id <key-id> --mode grace
 *   pnpm --filter @loyaltyos/api admin:apikey:revoke --id <key-id>
 *
 * The plaintext key is printed exactly once on create/rotate (never stored).
 */

const MAX_GRACE_HOURS = 168;
const DEFAULT_GRACE_HOURS = 24;

interface Options {
  program?: string;
  name?: string;
  scope?: string;
  expires?: string;
  id?: string;
  mode?: string;
  graceHours?: number;
}

function parseArgs(argv: string[]): Options {
  const opts: Options = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const next = argv[i + 1];
    if (!next) {
      continue;
    }
    if (arg === "--program") {
      opts.program = next;
      i++;
    } else if (arg === "--name") {
      opts.name = next;
      i++;
    } else if (arg === "--scope") {
      opts.scope = next;
      i++;
    } else if (arg === "--expires") {
      opts.expires = next;
      i++;
    } else if (arg === "--id") {
      opts.id = next;
      i++;
    } else if (arg === "--mode") {
      opts.mode = next;
      i++;
    } else if (arg === "--grace-hours") {
      opts.graceHours = Number(next);
      i++;
    }
  }
  return opts;
}

function usage(): never {
  console.error(
    "Usage: api-key <create|list|revoke|rotate> [--program <id>] [--name <name>] [--scope SERVER|CLIENT] [--expires <ISO>] [--id <id>] [--mode immediate|grace] [--grace-hours <n>]",
  );
  process.exit(1);
}

async function main(): Promise<void> {
  const command = process.argv[2];
  const opts = parseArgs(process.argv.slice(3));

  const prisma = createPrismaClient({
    connectionString: process.env.MIGRATION_DATABASE_URL ?? process.env.DATABASE_URL,
    log: ["warn", "error"],
  });

  try {
    if (command === "create") {
      if (!opts.program || !opts.name) {
        usage();
      }
      const scope = opts.scope ?? "SERVER";
      if (scope !== "SERVER" && scope !== "CLIENT") {
        console.error(`Invalid --scope "${scope}". Expected SERVER or CLIENT.`);
        process.exit(1);
      }

      const { token, tokenHash, prefix } = generateApiKey();
      const created = await prisma.apiKey.create({
        data: {
          programId: opts.program,
          keyHash: tokenHash,
          prefix,
          name: opts.name,
          scope,
          expiresAt: opts.expires ? new Date(opts.expires) : null,
        },
      });

      console.log(
        `Created API key "${created.name ?? ""}" (${created.scope}) for program ${opts.program}`,
      );
      console.log(`Key (copy now — it will not be shown again):`);
      console.log(token);
      return;
    }

    if (command === "list") {
      const keys = opts.program
        ? await prisma.apiKey.findMany({
            where: { programId: opts.program },
            orderBy: { createdAt: "desc" },
          })
        : await prisma.apiKey.findMany({ orderBy: { createdAt: "desc" } });

      for (const k of keys) {
        const state = !k.isActive
          ? "revoked"
          : k.expiresAt && k.expiresAt < new Date()
            ? "expired"
            : "active";
        const prev =
          k.previousKeyExpiresAt && k.previousKeyExpiresAt > new Date()
            ? ` (previous key valid until ${k.previousKeyExpiresAt.toISOString()})`
            : "";
        console.log(
          `${k.id}\t${k.prefix}…\t${k.scope}\t${k.name ?? ""}\t${state}\tprogram ${k.programId}${prev}`,
        );
      }
      return;
    }

    if (command === "revoke") {
      if (!opts.id) {
        usage();
      }
      const key = await prisma.apiKey.findUnique({ where: { id: opts.id } });
      if (!key) {
        console.error(`No API key found with id ${opts.id}.`);
        process.exit(1);
      }
      await prisma.apiKey.update({ where: { id: opts.id }, data: { isActive: false } });
      console.log(`Revoked API key "${key.name ?? ""}" (${key.id}).`);
      return;
    }

    if (command === "rotate") {
      if (!opts.id) {
        usage();
      }
      const mode = opts.mode ?? "grace";
      if (mode !== "immediate" && mode !== "grace") {
        console.error(`Invalid --mode "${mode}". Expected immediate or grace.`);
        process.exit(1);
      }
      const graceHours = mode === "grace" ? (opts.graceHours ?? DEFAULT_GRACE_HOURS) : null;
      if (
        graceHours !== null &&
        (!Number.isInteger(graceHours) || graceHours < 1 || graceHours > MAX_GRACE_HOURS)
      ) {
        console.error(`--grace-hours must be an integer between 1 and ${String(MAX_GRACE_HOURS)}.`);
        process.exit(1);
      }

      const key = await prisma.apiKey.findUnique({ where: { id: opts.id } });
      if (!key) {
        console.error(`No API key found with id ${opts.id}.`);
        process.exit(1);
      }

      const { token, tokenHash, prefix } = generateApiKey();
      const rotated = await prisma.apiKey.update({
        where: { id: opts.id },
        data: {
          keyHash: tokenHash,
          prefix,
          previousKeyHash: key.keyHash,
          previousKeyExpiresAt:
            graceHours !== null ? new Date(Date.now() + graceHours * 60 * 60 * 1000) : null,
        },
      });

      console.log(`Rotated API key "${rotated.name ?? ""}" (${rotated.id}, ${mode}).`);
      if (rotated.previousKeyExpiresAt) {
        console.log(`Previous key valid until ${rotated.previousKeyExpiresAt.toISOString()}.`);
      }
      console.log(`New key (copy now — it will not be shown again):`);
      console.log(token);
      return;
    }

    usage();
  } finally {
    await prisma.$disconnect();
  }
}

void main().catch((error: unknown) => {
  console.error("Failed:", (error as Error).message);
  process.exit(1);
});

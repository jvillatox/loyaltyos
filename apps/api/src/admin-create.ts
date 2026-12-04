import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { hashPassword } from "@loyaltyos/core";
import type { AdminRole, AdminUser } from "@loyaltyos/db";
import { createPrismaClient } from "@loyaltyos/db";
import { isAdminRole } from "@loyaltyos/permissions";

import type { TenancyUserMirror, TenantDb } from "./lib/tenancy-users.js";
import { ensureDefaultOrganization, syncTenancyUserToAdminUser } from "./lib/tenancy-users.js";

/**
 * Create an admin user from the command line.
 *
 *   pnpm --filter @loyaltyos/api admin:create \
 *     --email operator@loyaltyos.dev --role OPERATOR --program prog_dev
 *
 * The password is read from stdin (never passed as an argument, so it does not
 * appear in shell history or the process list).
 */

interface Options {
  email: string;
  role: string;
  programId: string;
  name?: string;
}

export interface CreateAdminInput {
  email: string;
  name: string;
  role: AdminRole;
  programId: string;
  passwordHash: string;
}

// Creates an admin identity: the tenancy `User` + default-org membership are the
// source of truth (PR 7), and the AdminUser is the reverse mirror kept in sync in
// the same transaction for the 2-release rollback window (docs/design/tenancy.md
// §7). Exported for the CLI test; the sync step is injectable so tests can force
// a failure and assert the rollback.
export async function createAdminUser(
  db: TenantDb,
  input: CreateAdminInput,
  sync: (db: TenantDb, input: TenancyUserMirror) => Promise<AdminUser> = syncTenancyUserToAdminUser,
): Promise<AdminUser> {
  const org = await ensureDefaultOrganization(db);
  const user = await db.user.create({
    data: {
      email: input.email.toLowerCase(),
      name: input.name,
      passwordHash: input.passwordHash,
      status: "ACTIVE",
      locale: "es-MX",
    },
  });
  const membership = await db.organizationMembership.create({
    data: {
      userId: user.id,
      organizationId: org.id,
      role: input.role,
      programIds: [input.programId],
      status: "ACTIVE",
    },
  });
  return sync(db, {
    user: {
      email: user.email,
      passwordHash: user.passwordHash,
      name: user.name,
      status: user.status,
      locale: user.locale,
      lastLoginAt: user.lastLoginAt,
    },
    membership: {
      role: membership.role,
      programIds: membership.programIds,
      status: membership.status,
    },
    programId: input.programId,
  });
}

function parseArgs(argv: string[]): Options {
  const opts: Options = { email: "", role: "", programId: "" };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const next = argv[i + 1];
    if (arg === "--email" && next) {
      opts.email = next;
      i++;
    } else if (arg === "--role" && next) {
      opts.role = next;
      i++;
    } else if (arg === "--program" && next) {
      opts.programId = next;
      i++;
    } else if (arg === "--name" && next) {
      opts.name = next;
      i++;
    }
  }
  return opts;
}

function readPassword(prompt: string): Promise<string> {
  return new Promise((resolve, reject) => {
    process.stdout.write(prompt);
    const isTTY = Boolean(process.stdin.isTTY);
    if (isTTY) {
      process.stdin.setRawMode(true);
    }
    process.stdin.resume();
    process.stdin.setEncoding("utf8");

    let value = "";
    const onData = (chunk: string) => {
      for (const ch of chunk) {
        const code = ch.charCodeAt(0);
        if (code === 3) {
          // Ctrl+C
          cleanup();
          process.stdout.write("\n");
          reject(new Error("aborted"));
          return;
        }
        if (code === 13 || code === 10) {
          // Enter
          cleanup();
          process.stdout.write("\n");
          resolve(value);
          return;
        }
        if (code === 127 || code === 8) {
          // Backspace
          value = value.slice(0, -1);
        } else {
          value += ch;
        }
      }
    };
    const cleanup = () => {
      process.stdin.off("data", onData);
      if (isTTY) {
        process.stdin.setRawMode(false);
      }
      process.stdin.pause();
    };
    process.stdin.on("data", onData);
  });
}

async function main(): Promise<void> {
  const opts = parseArgs(process.argv.slice(2));

  if (!opts.email) {
    console.error("Missing required --email");
    process.exit(1);
  }
  if (!isAdminRole(opts.role)) {
    console.error(`Invalid --role "${opts.role}". Expected SUPER_ADMIN, OPERATOR, or ANALYST.`);
    process.exit(1);
  }
  const role = opts.role;
  if (!opts.programId) {
    console.error("Missing required --program");
    process.exit(1);
  }

  const password = await readPassword(`Password for ${opts.email}: `);
  if (password.length < 8) {
    console.error("Password must be at least 8 characters");
    process.exit(1);
  }

  const prisma = createPrismaClient({
    connectionString: process.env.MIGRATION_DATABASE_URL ?? process.env.DATABASE_URL,
    log: ["warn", "error"],
  });
  try {
    const passwordHash = await hashPassword(password);
    const admin = await prisma.$transaction((tx) =>
      createAdminUser(tx, {
        email: opts.email,
        name: opts.name ?? opts.email,
        role,
        programId: opts.programId,
        passwordHash,
      }),
    );
    console.log(`Created admin ${admin.email} (${admin.role}) in program ${admin.programId}`);
  } catch (err) {
    const message = (err as Error).message;
    if (message.includes("Unique constraint failed") || message.includes("P2002")) {
      console.error(`An admin with email ${opts.email} already exists.`);
    } else {
      console.error("Failed to create admin:", message);
    }
    process.exit(1);
  } finally {
    await prisma.$disconnect();
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  void main();
}

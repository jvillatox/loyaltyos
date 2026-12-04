import { decrypt, encrypt, getMasterKey } from "@loyaltyos/coalition";
import { createPrismaClient, type PrismaClient } from "@loyaltyos/db";

import { redactSecrets } from "./lib/provision-db-roles.js";

/**
 * Re-encrypts every CoalitionConfig credential with the current master key.
 *
 *   pnpm --filter @loyaltyos/api coalition:reencrypt --from-key <old-key>
 *
 * The new key is read from KMS_MASTER_KEY (validated by `getMasterKey`). The old
 * key is passed explicitly so operators can migrate credentials that were written
 * with the development fallback (or any previous key). Secrets are never logged.
 *
 * This is a cross-tenant administrative operation: it reads CoalitionConfig rows
 * across every organization, so it runs as the owner role (MIGRATION_DATABASE_URL,
 * falling back to DATABASE_URL). Under TENANCY_RLS=enforce the least-privileged
 * `loyaltyos_app` role cannot read those rows without a tenant context, so the
 * script refuses to run unless the connection role can bypass row-level security.
 */

function parseFromKey(argv: string[]): string {
  for (let i = 0; i < argv.length; i++) {
    const next = argv[i + 1];
    if (argv[i] === "--from-key" && next) {
      return next;
    }
  }
  console.error("Usage: coalition-reencrypt --from-key <old-key>");
  process.exit(1);
}

// Fails visibly if the connection role cannot read CoalitionConfig across orgs
// (i.e. it would silently return 0 rows under RLS). The owner role that created
// the tables is a superuser or has BYPASSRLS; the app role has neither.
async function assertOwnerCanReadConfigs(db: PrismaClient): Promise<void> {
  const rows = await db.$queryRawUnsafe<{ rolsuper: boolean; rolbypassrls: boolean }[]>(
    `SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user`,
  );
  const role = rows[0] ?? { rolsuper: false, rolbypassrls: false };
  if (role.rolsuper || role.rolbypassrls) {
    return;
  }
  throw new Error(
    "coalition:reencrypt must run as the owner role so it can read every organization's " +
      "CoalitionConfig. Set MIGRATION_DATABASE_URL to the owner role (the connection must be a " +
      "superuser or a role with BYPASSRLS); DATABASE_URL connects as loyaltyos_app, which cannot " +
      "read tenant rows without a tenant context under TENANCY_RLS=enforce.",
  );
}

async function main(): Promise<void> {
  const fromKey = parseFromKey(process.argv.slice(2));
  const toKey = getMasterKey();

  const ownerUrl = process.env.MIGRATION_DATABASE_URL ?? process.env.DATABASE_URL;
  if (!ownerUrl) {
    console.error(
      "coalition:reencrypt skipped: neither MIGRATION_DATABASE_URL nor DATABASE_URL is set.",
    );
    process.exit(1);
  }

  const db = createPrismaClient({ connectionString: ownerUrl });

  try {
    await assertOwnerCanReadConfigs(db);

    const configs = await db.coalitionConfig.findMany();

    let migrated = 0;
    let skipped = 0;

    for (const config of configs) {
      let plaintext: string;
      try {
        plaintext = decrypt(config.encryptedCredentials, fromKey);
      } catch {
        // Not decryptable with the provided old key — either already re-encrypted
        // or encrypted with a different key. Leave it untouched.
        skipped += 1;
        continue;
      }

      const reEncrypted = encrypt(plaintext, toKey);
      await db.coalitionConfig.update({
        where: { id: config.id },
        data: { encryptedCredentials: reEncrypted },
      });
      migrated += 1;
    }

    console.log(
      `Re-encrypted ${String(migrated)} coalition credential(s); skipped ${String(skipped)} that did not match the old key.`,
    );
  } finally {
    await db.$disconnect();
  }
}

void main().catch((error: unknown) => {
  const secrets = [process.env.MIGRATION_DATABASE_URL, process.env.DATABASE_URL].filter(
    (value): value is string => Boolean(value),
  );
  console.error(
    "Failed:",
    redactSecrets(error instanceof Error ? error.message : String(error), secrets),
  );
  process.exit(1);
});

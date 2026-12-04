/* eslint-disable @typescript-eslint/no-non-null-assertion, @typescript-eslint/no-unnecessary-condition */

import { hashPassword } from "@loyaltyos/core";
import { createPrismaClient } from "@loyaltyos/db";

import { createAdminUser } from "../src/admin-create.js";
import { apiKeyPrefix, hashToken } from "../src/lib/personal-access-token.js";
import { backfillOrganizationColumns } from "../src/lib/tenancy-org.js";
import { ensureDefaultOrganization } from "../src/lib/tenancy-users.js";

const prisma = createPrismaClient({
  connectionString: process.env.MIGRATION_DATABASE_URL ?? process.env.DATABASE_URL,
  log: ["warn", "error"],
});

async function main(): Promise<void> {
  console.log("Seeding LoyaltyOS demo data...\n");

  // Clean existing data in reverse dependency order
  await prisma.pointTransaction.deleteMany();
  await prisma.coalitionTransaction.deleteMany();
  await prisma.coalitionAccount.deleteMany();
  await prisma.memberTier.deleteMany();
  await prisma.memberBadge.deleteMany();
  await prisma.couponRedemption.deleteMany();
  await prisma.rewardRedemption.deleteMany();
  await prisma.notification.deleteMany();
  await prisma.auditLog.deleteMany();
  await prisma.pointAccount.deleteMany();
  await prisma.pointAdjustmentRequest.deleteMany();
  await prisma.memberSessionToken.deleteMany();
  await prisma.member.deleteMany();
  await prisma.adminUser.deleteMany();
  await prisma.organizationMembership.deleteMany();
  await prisma.user.deleteMany();
  await prisma.campaignVariant.deleteMany();
  await prisma.campaign.deleteMany();
  await prisma.coupon.deleteMany();
  await prisma.reward.deleteMany();
  await prisma.badge.deleteMany();
  await prisma.segment.deleteMany();
  await prisma.pointRule.deleteMany();
  await prisma.notificationTemplate.deleteMany();
  await prisma.webhookSubscription.deleteMany();
  await prisma.apiKey.deleteMany();
  await prisma.tier.deleteMany();
  await prisma.event.deleteMany();
  await prisma.program.deleteMany();
  // Program now references Organization (RESTRICT), so the org must be deleted
  // after the programs that point at it.
  await prisma.organization.deleteMany();
  console.log("Cleaned existing data.\n");

  const org = await ensureDefaultOrganization(prisma);

  // === Program ===
  const program = await prisma.program.create({
    data: {
      id: "prog_dev",
      name: "LoyaltyOS Demo",
      description: "Demo program for development and testing",
      pointsUnit: "Stars",
      organizationId: org.id,
    },
  });
  console.log(`Created program: ${program.name} (${program.id})`);

  // === API Key ===
  // Only the SHA-256 hash + a visible prefix are stored; the plaintext is printed
  // once below. "dev-key" stays a low-entropy dev-only constant, gated in
  // production by assertNoDefaultApiKey.
  const devKey = "dev-key";
  await prisma.apiKey.create({
    data: {
      keyHash: hashToken(devKey),
      prefix: apiKeyPrefix(devKey),
      name: "Development Key",
      scope: "SERVER",
      programId: program.id,
      isActive: true,
    },
  });
  console.log(`Created API key: ${devKey}`);

  // === Admin Users ===
  // Created via the inverted path (PR 7): the tenancy User + default-org
  // membership are the source of truth, and the AdminUser is the reverse mirror.
  const adminPassword = process.env.ADMIN_DEFAULT_PASSWORD ?? "admin123";
  const hashedPassword = await hashPassword(adminPassword);
  const admin = await createAdminUser(prisma, {
    email: "admin@loyaltyos.dev",
    name: "Admin Demo",
    role: "SUPER_ADMIN",
    programId: program.id,
    passwordHash: hashedPassword,
  });
  console.log(`Created admin user: ${admin.email}`);

  // Demo users for the other two roles (RBAC).
  const operator = await createAdminUser(prisma, {
    email: "operator@loyaltyos.dev",
    name: "Operator Demo",
    role: "OPERATOR",
    programId: program.id,
    passwordHash: hashedPassword,
  });
  const analyst = await createAdminUser(prisma, {
    email: "analyst@loyaltyos.dev",
    name: "Analyst Demo",
    role: "ANALYST",
    programId: program.id,
    passwordHash: hashedPassword,
  });
  console.log(
    `Created admin users: ${admin.email} (SUPER_ADMIN), ${operator.email} (OPERATOR), ${analyst.email} (ANALYST)`,
  );
  console.log(`Admin password:      ${adminPassword} (change in production!)`);

  // === Tiers ===
  const tiers = await Promise.all([
    prisma.tier.create({
      data: {
        programId: program.id,
        name: "Silver",
        rank: 1,
        minPoints: 0,
        color: "#94a3b8",
      },
    }),
    prisma.tier.create({
      data: {
        programId: program.id,
        name: "Gold",
        rank: 2,
        minPoints: 5000,
        color: "#eab308",
      },
    }),
    prisma.tier.create({
      data: {
        programId: program.id,
        name: "Platinum",
        rank: 3,
        minPoints: 20000,
        color: "#a855f7",
      },
    }),
  ]);
  console.log(`Created ${String(tiers.length)} tiers: ${tiers.map((t) => t.name).join(", ")}`);

  // === Point Rules ===
  const rules = await Promise.all([
    prisma.pointRule.create({
      data: {
        programId: program.id,
        eventType: "purchase",
        multiplier: 10,
        conditions: {},
        startsAt: new Date("2024-01-01"),
      },
    }),
    prisma.pointRule.create({
      data: {
        programId: program.id,
        eventType: "purchase",
        multiplier: 2,
        conditions: {},
        startsAt: new Date("2024-01-01"),
      },
    }),
  ]);
  console.log(`Created ${String(rules.length)} point rules`);

  // === Members ===
  const now = new Date();
  const daysAgo = (n: number): Date => new Date(now.getTime() - n * 24 * 60 * 60 * 1000);

  const memberData = [
    {
      firstName: "Carlos",
      lastName: "Mendoza",
      email: "carlos@example.com",
      phone: "+521234567890",
      joinedAt: daysAgo(180),
    },
    {
      firstName: "Ana",
      lastName: "García",
      email: "ana@example.com",
      phone: "+521234567891",
      joinedAt: daysAgo(150),
    },
    {
      firstName: "Luis",
      lastName: "Hernández",
      email: "luis@example.com",
      phone: null,
      joinedAt: daysAgo(120),
    },
    {
      firstName: "María",
      lastName: "López",
      email: "maria@example.com",
      phone: "+521234567893",
      joinedAt: daysAgo(90),
    },
    { firstName: "Pedro", lastName: "Ramírez", email: "pedro@example.com", joinedAt: daysAgo(80) },
    {
      firstName: "Sofía",
      lastName: "Díaz",
      email: "sofia@example.com",
      phone: "+521234567895",
      joinedAt: daysAgo(70),
    },
    { firstName: "Diego", lastName: "Torres", email: "diego@example.com", joinedAt: daysAgo(60) },
    {
      firstName: "Elena",
      lastName: "Flores",
      email: "elena@example.com",
      phone: "+521234567897",
      joinedAt: daysAgo(45),
    },
    { firstName: "Javier", lastName: "Reyes", email: "javier@example.com", joinedAt: daysAgo(30) },
    {
      firstName: "Lucía",
      lastName: "Morales",
      email: "lucia@example.com",
      phone: "+521234567899",
      joinedAt: daysAgo(15),
    },
    {
      firstName: "Roberto",
      lastName: "Ortega",
      email: "roberto@example.com",
      joinedAt: daysAgo(10),
    },
    {
      firstName: "Gabriela",
      lastName: "Vargas",
      email: "gabriela@example.com",
      phone: null,
      joinedAt: daysAgo(5),
    },
  ];

  const members = await Promise.all(
    memberData.map((m) =>
      prisma.member.create({
        data: {
          programId: program.id,
          firstName: m.firstName,
          lastName: m.lastName,
          email: m.email,
          phone: m.phone ?? null,
          tags: [],
          joinedAt: m.joinedAt,
        },
      }),
    ),
  );
  console.log(`Created ${String(members.length)} members`);

  // === Point Accounts ===
  const accountData = [80000, 12300, 45000, 3200, 7800, 15000, 1200, 25000, 5200, 1800, 900, 35000];
  const accounts = await Promise.all(
    members.map((member, i) =>
      prisma.pointAccount.create({
        data: {
          memberId: member.id,
          programId: program.id,
          balance: accountData[i] ?? 0,
          pendingBalance: 0,
          totalEarned: accountData[i] ?? 0,
          totalRedeemed: 0,
        },
      }),
    ),
  );
  console.log(`Created ${String(accounts.length)} point accounts`);

  // === Point Transactions ===
  for (let i = 0; i < members.length; i++) {
    const member = members[i];
    const account = accounts[i];
    if (!member || !account) continue;

    // Earn transactions
    const earnCount = 3 + Math.floor(Math.random() * 5);
    let balanceAfter = 0;
    for (let j = 0; j < earnCount; j++) {
      const amount = 500 + Math.floor(Math.random() * 5000);
      balanceAfter += amount;
      await prisma.pointTransaction.create({
        data: {
          accountId: account.id,
          programId: program.id,
          type: "EARN",
          amount,
          balanceAfter,
          source: j === 0 ? "signup_bonus" : "event:purchase",
          createdAt: daysAgo(Math.floor(Math.random() * 180)),
          idempotencyKey: `seed-${member.id}-earn-${String(j)}`,
        },
      });
    }

    // Some redeem transactions for select members
    if (i < 5) {
      const redeemAmount = Math.floor(balanceAfter * 0.3);
      balanceAfter -= redeemAmount;
      await prisma.pointTransaction.create({
        data: {
          accountId: account.id,
          programId: program.id,
          type: "REDEEM",
          amount: redeemAmount,
          balanceAfter,
          source: "reward_redemption",
          createdAt: daysAgo(Math.floor(Math.random() * 30)),
          idempotencyKey: `seed-${member.id}-redeem-1`,
        },
      });

      // Update the account
      await prisma.pointAccount.update({
        where: { id: account.id },
        data: { balance: balanceAfter, totalRedeemed: redeemAmount },
      });
    }
  }
  console.log("Created point transactions");

  // === Legacy lots (keep the lot invariant: balance = Σ(remaining) − debt) ===
  const seededAccounts = await prisma.pointAccount.findMany({
    where: { programId: program.id },
  });
  for (const account of seededAccounts) {
    if (account.balance > 0) {
      await prisma.pointLot.create({
        data: {
          accountId: account.id,
          programId: program.id,
          sourceTxId: null,
          originalAmount: account.balance,
          remaining: account.balance,
          expiresAt: null,
        },
      });
    } else if (account.balance < 0) {
      await prisma.pointAccount.update({
        where: { id: account.id },
        data: { debt: -account.balance },
      });
    }
  }
  console.log("Created legacy lots for seeded balances");

  // === Campaigns ===
  const campaigns = await Promise.all([
    prisma.campaign.create({
      data: {
        programId: program.id,
        name: "Weekend Double Points",
        type: "BONUS_POINTS",
        isActive: true,
        multiplier: 2,
        maxBudget: 100000,
        startsAt: daysAgo(30),
        endsAt: new Date(now.getTime() + 60 * 24 * 60 * 60 * 1000),
      },
    }),
    prisma.campaign.create({
      data: {
        programId: program.id,
        name: "Summer Flash Sale",
        type: "FLASH_SALE",
        isActive: false,
        multiplier: 1,
        maxBudget: 50000,
        startsAt: daysAgo(90),
        endsAt: daysAgo(60),
      },
    }),
  ]);
  console.log(`Created ${String(campaigns.length)} campaigns`);

  // === Coupons ===
  const coupons = await Promise.all([
    prisma.coupon.create({
      data: {
        programId: program.id,
        code: "WELCOME10",
        mode: "SHARED",
        discountType: "PERCENTAGE",
        discountValue: 10,
        usedCount: 3,
      },
    }),
    prisma.coupon.create({
      data: {
        programId: program.id,
        code: "VIP500",
        mode: "INDIVIDUAL",
        discountType: "FIXED",
        discountValue: 500,
        maxUses: 1,
        usedCount: 1,
      },
    }),
  ]);
  console.log(`Created ${String(coupons.length)} coupons`);

  // === Rewards ===
  const rewards = await Promise.all([
    prisma.reward.create({
      data: {
        programId: program.id,
        name: "Gift Card $200 MXN",
        pointsCost: 2000,
        stock: 50,
        category: "gift_cards",
        isActive: true,
      },
    }),
    prisma.reward.create({
      data: {
        programId: program.id,
        name: "Free Coffee",
        pointsCost: 300,
        stock: 100,
        category: "food_drinks",
        isActive: true,
      },
    }),
    prisma.reward.create({
      data: {
        programId: program.id,
        name: "Movie Ticket",
        pointsCost: 1500,
        stock: 25,
        category: "entertainment",
        isActive: true,
      },
    }),
  ]);
  console.log(`Created ${String(rewards.length)} rewards`);

  // === Badges ===
  const badges = await Promise.all([
    prisma.badge.create({
      data: {
        programId: program.id,
        name: "Early Adopter",
        type: "STATUS",
        conditions: {},
      },
    }),
    prisma.badge.create({
      data: {
        programId: program.id,
        name: "Big Spender",
        type: "ACHIEVEMENT",
        conditions: {},
      },
    }),
  ]);
  console.log(`Created ${String(badges.length)} badges`);

  // Assign badges to some members
  const [m0, m1, m2, , , , m6] = members;
  const [badge0, badge1] = badges;
  const [tier0, tier1, tier2] = tiers;
  if (!(m0 && m1 && m2 && m6 && badge0 && badge1 && tier0 && tier1 && tier2)) {
    throw new Error("Seed data consistency error: missing expected members, badges, or tiers");
  }

  await Promise.all([
    prisma.memberBadge.create({
      data: { memberId: m0.id, badgeId: badge0.id, progress: 1, unlockedAt: daysAgo(150) },
    }),
    prisma.memberBadge.create({
      data: { memberId: m1.id, badgeId: badge0.id, progress: 1, unlockedAt: daysAgo(100) },
    }),
    prisma.memberBadge.create({
      data: { memberId: m0.id, badgeId: badge1.id, progress: 1, unlockedAt: daysAgo(90) },
    }),
  ]);

  // Assign tiers
  await Promise.all([
    prisma.memberTier.create({
      data: { memberId: m0.id, tierId: tier2.id, upgradedAt: daysAgo(90) },
    }),
    prisma.memberTier.create({
      data: { memberId: m1.id, tierId: tier1.id, upgradedAt: daysAgo(60) },
    }),
    prisma.memberTier.create({
      data: { memberId: m2.id, tierId: tier1.id, upgradedAt: daysAgo(45) },
    }),
    prisma.memberTier.create({
      data: { memberId: m6.id, tierId: tier0.id, upgradedAt: daysAgo(30) },
    }),
  ]);

  // === Segment ===
  await prisma.segment.create({
    data: {
      programId: program.id,
      name: "High Value Members",
      type: "DYNAMIC",
      rules: { field: "totalEarned", operator: "$gte", value: 10000 },
    },
  });

  // === Events ===
  await Promise.all(
    members.slice(0, 6).map((m, i) =>
      prisma.event.create({
        data: {
          programId: program.id,
          type: i < 2 ? "registration" : "purchase",
          memberId: m.id,
          payload: i < 2 ? {} : { amount: 2500 + i * 500 },
          idempotencyKey: `seed-event-${String(i)}`,
          processed: true,
          processedAt: m.joinedAt,
        },
      }),
    ),
  );
  console.log("Created events, tiers, badges, and segment assignments\n");

  // === Notification Templates (both locales) ===
  await prisma.notificationTemplate.create({
    data: {
      programId: program.id,
      name: "Points Earned",
      locale: "es-MX",
      channel: "EMAIL",
      triggerEvent: "points.earned",
      subject: "¡Ganaste {{points}} puntos!",
      bodyHtml:
        "<h1>¡Puntos Ganados! 🎉</h1><p>Hola {{member.firstName}},</p><p>Acabas de ganar <strong>{{points}} puntos</strong>. Tu nuevo saldo es <strong>{{balance}} puntos</strong>.</p>",
    },
  });

  await prisma.notificationTemplate.create({
    data: {
      programId: program.id,
      name: "Points Earned",
      locale: "en-US",
      channel: "EMAIL",
      triggerEvent: "points.earned",
      subject: "You earned {{points}} points!",
      bodyHtml:
        "<h1>Points Earned 🎉</h1><p>Hi {{member.firstName}},</p><p>You just earned <strong>{{points}} points</strong>! Your new balance is <strong>{{balance}} points</strong>.</p>",
    },
  });
  console.log("Created notification templates: Points Earned (es-MX, en-US)");

  await prisma.notificationTemplate.create({
    data: {
      programId: program.id,
      name: "Magic Link",
      locale: "es-MX",
      channel: "EMAIL",
      triggerEvent: "auth.magic_link",
      subject: "Inicia sesión en {{program.name}}",
      bodyHtml:
        '<h1>Inicia sesión en {{program.name}}</h1><p>Hola {{member.firstName}},</p><p>Haz clic en el enlace para iniciar sesión en tu cuenta de recompensas:</p><p><a href="{{magicLinkUrl}}">Iniciar sesión en {{program.name}}</a></p><p>Este enlace expira en 15 minutos. Si no lo solicitaste, puedes ignorar este correo.</p>',
    },
  });

  await prisma.notificationTemplate.create({
    data: {
      programId: program.id,
      name: "Magic Link",
      locale: "en-US",
      channel: "EMAIL",
      triggerEvent: "auth.magic_link",
      subject: "Sign in to {{program.name}}",
      bodyHtml:
        '<h1>Sign in to {{program.name}}</h1><p>Hi {{member.firstName}},</p><p>Click the link below to sign in to your rewards account:</p><p><a href="{{magicLinkUrl}}">Sign in to {{program.name}}</a></p><p>This link expires in 15 minutes. If you didn\'t request this, you can safely ignore this email.</p>',
    },
  });
  console.log("Created notification templates: Magic Link (es-MX, en-US)");

  // Additional templates for both locales
  const templateDefs = [
    {
      name: "Welcome",
      triggerEvent: "member.registered",
      esMX: {
        subject: "¡Bienvenido a {{program.name}}!",
        bodyHtml:
          "<h1>¡Bienvenido {{member.firstName}}!</h1><p>Gracias por unirte a <strong>{{program.name}}</strong>. Empieza a ganar puntos hoy.</p>",
      },
      enUS: {
        subject: "Welcome to {{program.name}}!",
        bodyHtml:
          "<h1>Welcome {{member.firstName}}!</h1><p>Thanks for joining <strong>{{program.name}}</strong>. Start earning points today.</p>",
      },
    },
    {
      name: "Points Redeemed",
      triggerEvent: "points.redeemed",
      esMX: {
        subject: "Canjeaste {{points}} puntos",
        bodyHtml:
          "<h1>Puntos Canjeados</h1><p>Hola {{member.firstName}},</p><p>Canjeaste <strong>{{points}} puntos</strong> por <strong>{{reward.name}}</strong>.</p>",
      },
      enUS: {
        subject: "You redeemed {{points}} points",
        bodyHtml:
          "<h1>Points Redeemed</h1><p>Hi {{member.firstName}},</p><p>You redeemed <strong>{{points}} points</strong> for <strong>{{reward.name}}</strong>.</p>",
      },
    },
    {
      name: "Coupon Issued",
      triggerEvent: "coupon.issued",
      esMX: {
        subject: "¡Tienes un cupón nuevo!",
        bodyHtml:
          "<h1>¡Cupón Disponible!</h1><p>Hola {{member.firstName}},</p><p>Tienes un cupón: <strong>{{coupon.code}}</strong>. Válido hasta {{coupon.expiresAt}}.</p>",
      },
      enUS: {
        subject: "You've got a new coupon!",
        bodyHtml:
          "<h1>Coupon Available!</h1><p>Hi {{member.firstName}},</p><p>Your coupon: <strong>{{coupon.code}}</strong>. Valid until {{coupon.expiresAt}}.</p>",
      },
    },
    {
      name: "Tier Changed",
      triggerEvent: "tier.changed",
      esMX: {
        subject: "¡Subiste de nivel a {{tier.name}}!",
        bodyHtml:
          "<h1>¡Nuevo Nivel!</h1><p>Hola {{member.firstName}},</p><p>Felicitaciones, has alcanzado el nivel <strong>{{tier.name}}</strong>.</p>",
      },
      enUS: {
        subject: "You've reached {{tier.name}} tier!",
        bodyHtml:
          "<h1>New Tier!</h1><p>Hi {{member.firstName}},</p><p>Congratulations, you've reached the <strong>{{tier.name}}</strong> tier.</p>",
      },
    },
    {
      name: "Expiration Warning",
      triggerEvent: "points.expiring",
      esMX: {
        subject: "{{points}} puntos por vencer",
        bodyHtml:
          "<h1>Puntos por Vencer</h1><p>Hola {{member.firstName}},</p><p>Tienes <strong>{{points}} puntos</strong> que vencerán el {{expirationDate}}. ¡Úsalos antes de que expiren!</p>",
      },
      enUS: {
        subject: "{{points}} points expiring soon",
        bodyHtml:
          "<h1>Points Expiring</h1><p>Hi {{member.firstName}},</p><p>You have <strong>{{points}} points</strong> expiring on {{expirationDate}}. Use them before they expire!</p>",
      },
    },
    {
      name: "Expiry Reminder",
      triggerEvent: "points.expiry_reminder",
      esMX: {
        subject: "{{programName}}: {{amount}} puntos por vencer",
        bodyHtml:
          '<h1>Tus puntos de {{programName}} están por vencer</h1><p>Hola {{member.firstName}},</p>{{#if (eq mode "PER_LOT")}}<p>Tienes <strong>{{amount}} puntos</strong> que vencen el {{formatDate date "long" _locale}}. Úsalos antes de esa fecha.</p>{{else}}<p>Tus <strong>{{amount}} puntos</strong> vencen el {{formatDate date "long" _locale}} si no tienes actividad. Basta con ganar o canjear puntos para mantenerlos.</p>{{/if}}<p><a href="{{portalUrl}}">Ver mis puntos</a></p><p>Recibes este correo porque eres miembro de {{programName}}.</p>',
      },
      enUS: {
        subject: "{{programName}}: {{amount}} points expiring soon",
        bodyHtml:
          '<h1>Your {{programName}} points are expiring soon</h1><p>Hi {{member.firstName}},</p>{{#if (eq mode "PER_LOT")}}<p>You have <strong>{{amount}} points</strong> expiring on {{formatDate date "long" _locale}}. Use them before then.</p>{{else}}<p>Your <strong>{{amount}} points</strong> expire on {{formatDate date "long" _locale}} if you stay inactive. Earn or redeem points to keep them.</p>{{/if}}<p><a href="{{portalUrl}}">View my points</a></p><p>You\'re receiving this email because you\'re a member of {{programName}}.</p>',
      },
    },
  ];

  for (const def of templateDefs) {
    await prisma.notificationTemplate.create({
      data: {
        programId: program.id,
        name: def.name,
        locale: "es-MX",
        channel: "EMAIL",
        triggerEvent: def.triggerEvent,
        subject: def.esMX.subject,
        bodyHtml: def.esMX.bodyHtml,
      },
    });
    await prisma.notificationTemplate.create({
      data: {
        programId: program.id,
        name: def.name,
        locale: "en-US",
        channel: "EMAIL",
        triggerEvent: def.triggerEvent,
        subject: def.enUS.subject,
        bodyHtml: def.enUS.bodyHtml,
      },
    });
  }
  console.log(
    "Created additional notification templates (both locales): Welcome, Points Redeemed, Coupon Issued, Tier Changed, Expiration Warning, Expiry Reminder",
  );

  // Fill organizationId on every §3.1 row from the default Organization. The seed
  // writes children directly (no per-row organizationId), so the idempotent batch
  // backfill sets them all in one pass — the same path the migration CLI uses.
  await backfillOrganizationColumns(prisma);

  // === Summary ===
  const counts = {
    programs: await prisma.program.count(),
    members: await prisma.member.count(),
    pointAccounts: await prisma.pointAccount.count(),
    pointTransactions: await prisma.pointTransaction.count(),
    tiers: await prisma.tier.count(),
    campaigns: await prisma.campaign.count(),
    coupons: await prisma.coupon.count(),
    rewards: await prisma.reward.count(),
    badges: await prisma.badge.count(),
    apiKeys: await prisma.apiKey.count(),
    adminUsers: await prisma.adminUser.count(),
  };

  console.log("Seed complete!\n");
  console.table(counts);

  console.log("\n" + "=".repeat(60));
  console.log("Demo credentials");
  console.log("=".repeat(60));
  console.log(`Program ID:           ${program.id}`);
  console.log(`Program Name:         ${program.name}`);
  console.log(`API Key (X-API-Key):  ${devKey}`);
  console.log(`Admin Email:          ${admin.email}`);
  console.log(`Admin Password:       ${adminPassword}   (dev only)`);
  console.log(`Demo Member ID:       ${members[0]!.id}`);
  console.log(`Demo Member Email:    ${members[0]!.email ?? ""}`);
  console.log(`Notification Templates:  ${String(await prisma.notificationTemplate.count())}`);
  console.log("=".repeat(60));
  console.log("\nNext steps:");
  console.log("  Portal:   http://localhost:5174");
  console.log("  Admin:    http://localhost:5173");
  console.log("  API docs: http://localhost:3002/docs");
  console.log("  MailHog:  http://localhost:8025");
  console.log("  Adminer:  http://localhost:8080");
  console.log("");
}

main()
  .then(() => {
    void prisma.$disconnect();
  })
  .catch((err: unknown) => {
    console.error("Seed failed:", err);
    void prisma.$disconnect();
    process.exit(1);
  });

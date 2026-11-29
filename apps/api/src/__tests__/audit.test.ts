import { beforeEach, describe, expect, it, vi } from "vitest";

const mockPrisma = vi.hoisted(() => ({
  auditLog: {
    create: vi.fn(),
  },
  program: {
    findUnique: vi.fn(),
  },
}));

vi.mock("../db.js", () => ({
  prisma: mockPrisma,
}));

import { audit } from "../lib/audit.js";

beforeEach(() => {
  vi.clearAllMocks();
  mockPrisma.program.findUnique.mockResolvedValue({ organizationId: "org-1" });
});

describe("audit()", () => {
  it("records actorType=API_KEY and actorId=<apiKey.id> when actor is API_KEY", async () => {
    mockPrisma.auditLog.create.mockResolvedValue({});

    await audit(
      "prog-1",
      { type: "API_KEY", id: "key-1" },
      "CREATE_NOTIFICATION_TEMPLATE",
      "NotificationTemplate",
      "tpl-1",
      { name: "Test" },
    );

    expect(mockPrisma.auditLog.create).toHaveBeenCalledTimes(1);
    const call = mockPrisma.auditLog.create.mock.calls[0]?.[0] as {
      data: {
        actorType: string;
        actorId: string;
        adminUserId: string | null;
        action: string;
        programId: string;
      };
    };
    expect(call.data.actorType).toBe("API_KEY");
    expect(call.data.actorId).toBe("key-1");
    expect(call.data.adminUserId).toBeNull();
    expect(call.data.action).toBe("CREATE_NOTIFICATION_TEMPLATE");
    expect(call.data.programId).toBe("prog-1");
  });

  it("writes adminUserId from actor.adminUserId (User.id → AdminUser.id bridge)", async () => {
    mockPrisma.auditLog.create.mockResolvedValue({});

    await audit(
      "prog-1",
      { type: "ADMIN_USER", id: "user-7", adminUserId: "admin-99" },
      "UPDATE_WEBHOOK",
      "WebhookSubscription",
      "wh-1",
    );

    expect(mockPrisma.auditLog.create).toHaveBeenCalledTimes(1);
    const call = mockPrisma.auditLog.create.mock.calls[0]?.[0] as {
      data: { actorType: string; actorId: string; adminUserId: string | null };
    };
    expect(call.data.actorType).toBe("ADMIN_USER");
    expect(call.data.actorId).toBe("user-7");
    expect(call.data.adminUserId).toBe("admin-99");
  });

  it("writes patId to the column and metadata from actor.patId", async () => {
    mockPrisma.auditLog.create.mockResolvedValue({});

    await audit(
      "prog-1",
      { type: "ADMIN_USER", id: "user-7", adminUserId: "admin-99", patId: "pat-42" },
      "OTHER",
      "personal_access_token",
      "pat-42",
    );

    expect(mockPrisma.auditLog.create).toHaveBeenCalledTimes(1);
    const call = mockPrisma.auditLog.create.mock.calls[0]?.[0] as {
      data: { patId: string | null; metadata: { patId?: string } };
    };
    expect(call.data.patId).toBe("pat-42");
    expect(call.data.metadata.patId).toBe("pat-42");
  });

  it("sets patId to null when the actor has no patId", async () => {
    mockPrisma.auditLog.create.mockResolvedValue({});

    await audit(
      "prog-1",
      { type: "API_KEY", id: "key-5" },
      "DELETE_WEBHOOK",
      "WebhookSubscription",
      "wh-2",
    );

    const call = mockPrisma.auditLog.create.mock.calls[0]?.[0] as {
      data: { patId: string | null };
    };
    expect(call.data.patId).toBeNull();
  });

  it("sets adminUserId to null when actorType is API_KEY", async () => {
    mockPrisma.auditLog.create.mockResolvedValue({});

    await audit(
      "prog-1",
      { type: "API_KEY", id: "key-5" },
      "DELETE_WEBHOOK",
      "WebhookSubscription",
      "wh-2",
    );

    const call = mockPrisma.auditLog.create.mock.calls[0]?.[0] as {
      data: { adminUserId: string | null };
    };
    expect(call.data.adminUserId).toBeNull();
  });

  it("sets adminUserId to null when actorType is SYSTEM", async () => {
    mockPrisma.auditLog.create.mockResolvedValue({});

    await audit(
      "prog-1",
      { type: "SYSTEM", id: "cron-scheduler" },
      "DELETE_WEBHOOK",
      "WebhookSubscription",
      null,
    );

    const call = mockPrisma.auditLog.create.mock.calls[0]?.[0] as {
      data: { actorType: string; actorId: string; adminUserId: string | null };
    };
    expect(call.data.actorType).toBe("SYSTEM");
    expect(call.data.actorId).toBe("cron-scheduler");
    expect(call.data.adminUserId).toBeNull();
  });

  it("passes through entityId as null", async () => {
    mockPrisma.auditLog.create.mockResolvedValue({});

    await audit(
      "prog-1",
      { type: "SYSTEM", id: "system" },
      "DELETE_NOTIFICATION_TEMPLATE",
      "NotificationTemplate",
      null,
    );

    const call = mockPrisma.auditLog.create.mock.calls[0]?.[0] as {
      data: { entityId: string | null };
    };
    expect(call.data.entityId).toBeNull();
  });
});

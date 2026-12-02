import { describe, expect, it, vi } from "vitest";

import type { LoyaltyOSClient } from "../client.js";
import { organizationScopeGet } from "../tools/program.js";

describe("organization_scope_get", () => {
  it("returns the active organization, program, and member list from /admin/me", async () => {
    const organizations = [
      {
        id: "org_1",
        name: "Acme",
        role: "SUPER_ADMIN",
        programs: [{ id: "prog_1", name: "Loyalty" }],
      },
    ];
    const get = vi.fn().mockResolvedValue({
      data: {
        organizationId: "org_1",
        organizations,
        programId: "prog_1",
      },
    });
    const client = { get } as unknown as LoyaltyOSClient;

    const result = await organizationScopeGet(client);

    expect(get).toHaveBeenCalledWith("/api/v1/admin/me");
    expect(result.content[0]!.type).toBe("text");
    expect(JSON.parse(result.content[0]!.text)).toEqual({
      organizationId: "org_1",
      organizations,
      programId: "prog_1",
    });
  });
});

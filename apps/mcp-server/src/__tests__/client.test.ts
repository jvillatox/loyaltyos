import axios from "axios";
import { afterEach, describe, expect, it, vi } from "vitest";

import { LoyaltyOSClient } from "../client.js";

interface CreateConfig {
  headers?: Record<string, string>;
}

describe("LoyaltyOSClient program selection", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    delete process.env.LOYALTYOS_PROGRAM_ID;
  });

  it("sends X-Program-Id when LOYALTYOS_PROGRAM_ID is set", () => {
    const createSpy = vi.spyOn(axios, "create");
    process.env.LOYALTYOS_PROGRAM_ID = "prog_123";

    new LoyaltyOSClient("http://localhost:3002", "test-token");

    const config = createSpy.mock.calls[0]?.[0] as CreateConfig | undefined;
    expect(config?.headers?.["X-Program-Id"]).toBe("prog_123");
  });

  it("omits X-Program-Id when LOYALTYOS_PROGRAM_ID is unset", () => {
    const createSpy = vi.spyOn(axios, "create");
    delete process.env.LOYALTYOS_PROGRAM_ID;

    new LoyaltyOSClient("http://localhost:3002", "test-token");

    const config = createSpy.mock.calls[0]?.[0] as CreateConfig | undefined;
    expect(config?.headers?.["X-Program-Id"]).toBeUndefined();
  });

  it("always sends the personal access token as a Bearer credential", () => {
    const createSpy = vi.spyOn(axios, "create");
    delete process.env.LOYALTYOS_PROGRAM_ID;

    new LoyaltyOSClient("http://localhost:3002", "test-token");

    const config = createSpy.mock.calls[0]?.[0] as CreateConfig | undefined;
    expect(config?.headers?.Authorization).toBe("Bearer test-token");
  });
});

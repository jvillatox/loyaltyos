import { afterEach, describe, expect, it, vi } from "vitest";

import { getBusinessMetricsRegistry } from "../lib/business-metrics.js";
import { installProcessGuards, reportUnhandledRejection } from "../lib/process-guard.js";

// The process guard turns a background fire-and-forget rejection into a logged +
// counted event instead of an unhandled rejection that (on Node's default throw
// policy) would crash the process. `reportUnhandledRejection` is tested directly —
// triggering a real process-level rejection would leak into the runner's own
// unhandled-error reporting.

let dispose: (() => void) | undefined;

afterEach(() => {
  dispose?.();
  dispose = undefined;
  vi.restoreAllMocks();
});

describe("reportUnhandledRejection", () => {
  it("logs and counts a rejection without throwing", async () => {
    const logError = vi.fn();
    const before = await unhandledRejectionCount();

    expect(() =>
      reportUnhandledRejection(new Error("background task failed"), logError),
    ).not.toThrow();

    expect(logError).toHaveBeenCalledTimes(1);
    expect(logError).toHaveBeenCalledWith(
      expect.objectContaining({ message: "background task failed" }),
      "unhandled promise rejection",
    );

    expect(await unhandledRejectionCount()).toBe(before + 1);
  });
});

describe("installProcessGuards", () => {
  it("installs handlers and removes them on dispose", () => {
    const beforeRejection = process.listenerCount("unhandledRejection");
    const beforeException = process.listenerCount("uncaughtException");

    dispose = installProcessGuards(vi.fn());

    expect(process.listenerCount("unhandledRejection")).toBe(beforeRejection + 1);
    expect(process.listenerCount("uncaughtException")).toBe(beforeException + 1);

    dispose();
    dispose = undefined;

    expect(process.listenerCount("unhandledRejection")).toBe(beforeRejection);
    expect(process.listenerCount("uncaughtException")).toBe(beforeException);
  });
});

async function unhandledRejectionCount(): Promise<number> {
  const json = await getBusinessMetricsRegistry().getMetricsAsJSON();
  const metric = json.find((m) => m.name === "loyaltyos_unhandled_rejection_total");
  if (!metric) return 0;
  return metric.values.reduce((sum, sample) => sum + (sample.value as number), 0);
}

import { getBusinessMetrics } from "./business-metrics.js";

// Process-level safety net for async failures that escaped every `.catch` (docs/
// design/tenancy.md §6). The ambient-tx drain and `runAfterCommit` now catch their
// own rejections, but a fire-and-forget path can still regress; these handlers
// guarantee a failure is logged + counted instead of killing the process silently.
//
// Policy:
//   * `unhandledRejection` — an unhandled promise rejection is usually a background
//     task whose failure does not corrupt request-path state (e.g. a fan-out enqueue
//     that failed). Node's default since v15 is to throw and crash; crashing the
//     whole API for one background task is worse than logging + counting, so we
//     continue. The metric makes the leak visible for the next fix.
//   * `uncaughtException` — a synchronous exception escaped the event loop, so the
//     process state is unknown. The only safe action is a controlled exit; the
//     orchestrator (K8s/systemd) restarts it.

/** Logs + counts an unhandled promise rejection without exiting. Exported so the
 * policy is unit-testable without triggering a real process-level rejection. */
export function reportUnhandledRejection(
  reason: unknown,
  logError: (err: unknown, context: string) => void,
): void {
  getBusinessMetrics().unhandledRejectionTotal.inc({ kind: "unhandledRejection" });
  logError(reason, "unhandled promise rejection");
}

// Returns a dispose function that removes the handlers (used by tests to avoid
// leaking a listener into the rest of the suite).
export function installProcessGuards(
  logError: (err: unknown, context: string) => void,
): () => void {
  const onRejection = (reason: unknown): void => {
    reportUnhandledRejection(reason, logError);
  };

  const onException = (err: Error): void => {
    getBusinessMetrics().unhandledRejectionTotal.inc({ kind: "uncaughtException" });
    logError(err, "uncaught exception — shutting down");
    process.exit(1);
  };

  process.on("unhandledRejection", onRejection);
  process.on("uncaughtException", onException);

  return () => {
    process.removeListener("unhandledRejection", onRejection);
    process.removeListener("uncaughtException", onException);
  };
}

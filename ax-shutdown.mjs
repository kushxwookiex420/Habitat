/**
 * One idempotent shutdown path shared by every signal. Repeated invocations (SIGTERM then SIGINT,
 * or a double signal from a supervisor) run the side effects once and report that they were a
 * repeat, so listeners can be registered for both signals without double-closing the server.
 */
export function createShutdownHandler({ stopSweeper, stopWorkforce, closeServer, log = console } = {}) {
  let done = false;
  const handler = () => {
    if (done) return { ok: true, repeat: true };
    done = true;
    try { stopSweeper?.(); } catch (error) { log.warn?.("AX_SHUTDOWN_SWEEPER_FAILED", String(error?.message || error).slice(0, 80)); }
    try { stopWorkforce?.(); } catch (error) { log.warn?.("AX_SHUTDOWN_WORKFORCE_FAILED", String(error?.message || error).slice(0, 80)); }
    try { closeServer?.(); } catch (error) { log.warn?.("AX_SHUTDOWN_SERVER_FAILED", String(error?.message || error).slice(0, 80)); }
    return { ok: true, repeat: false };
  };
  return { handler, isDone: () => done };
}

/**
 * Logs an event name and, for errors, only the error's code or class.
 * Error messages can contain Redis arguments, tokens or addresses, so they are
 * never written out.
 */
export function log(event: string, error?: unknown): void {
  const line: Record<string, string> = { time: new Date().toISOString(), event };
  if (error !== undefined) {
    const { code, name } = (error ?? {}) as { code?: unknown; name?: unknown };
    line.error = typeof code === "string" ? code : typeof name === "string" ? name : "unknown";
  }
  console.log(JSON.stringify(line));
}

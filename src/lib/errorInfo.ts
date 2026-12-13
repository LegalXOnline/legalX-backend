/**
 * The safe, loggable shape of an unknown error: its code and message ONLY.
 *
 * Postgres / Supabase errors carry `details` and `hint` that can echo the
 * failing row — a client's customer notes, account id, idempotency key — and an
 * Error carries a stack. Logging the whole object (pino's default serializer)
 * puts that in Render's logs. This strips it to the two fields that identify a
 * failure without any PII: a `code` (when present) and a `message`.
 *
 * Razorpay SDK errors are shaped `{ statusCode, error: { code, description } }`
 * with no top-level message, so the nested `error.code` / `error.description`
 * are read as a fallback — otherwise a gateway failure would log as
 * `[object Object]` and be undiagnosable.
 */
export function errorInfo(err: unknown): { code?: string; message: string } {
  if (typeof err === 'string') return { message: err }
  if (err && typeof err === 'object') {
    const e = err as { code?: unknown; message?: unknown; error?: { code?: unknown; description?: unknown } }
    const nested = (e.error && typeof e.error === 'object') ? e.error : undefined
    const message =
      typeof e.message === 'string' ? e.message
      : typeof nested?.description === 'string' ? nested.description
      : String(err)
    const code =
      typeof e.code === 'string' ? e.code
      : typeof nested?.code === 'string' ? nested.code
      : undefined
    return code ? { code, message } : { message }
  }
  return { message: String(err) }
}

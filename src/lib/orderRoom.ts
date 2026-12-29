/** Small rules of the Order Room, free of the database so they can be tested alone. */

/**
 * How long one call token lasts. Short on purpose: Agora drops a caller whose
 * token lapses, so this is also the longest anyone can linger after hanging up,
 * and renewing it is how the server knows a call is still going.
 */
export const CALL_TOKEN_SECONDS = 180
/** How long a call rings before it counts as missed. */
export const CALL_RING_SECONDS = 60

/** The free allowance promised when the order was placed; the current setting
 *  only for orders older than that promise. */
export function freeCallSeconds(order: { free_call_minutes_snapshot?: number | null }, settingMinutes: number): number {
  return Math.max(0, Number(order.free_call_minutes_snapshot ?? settingMinutes)) * 60
}

export type FileKind = { mime: string; ext: string }

/** What a file is, from its own first bytes. The declared type is the sender's
 *  word, and the other side will open this. */
export function sniffFile(buf: Buffer): FileKind | null {
  if (buf.subarray(0, 1024).includes('%PDF-')) return { mime: 'application/pdf', ext: 'pdf' }
  if (buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return { mime: 'image/png', ext: 'png' }
  if (buf.length > 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return { mime: 'image/jpeg', ext: 'jpg' }
  return null
}

/**
 * The document-order lifecycle — the rules of the fulfilment state machine,
 * kept pure so they can be tested without a database. The routes own the side
 * effects (money, storage, notifications); these functions only answer "is this
 * move allowed, by whom, and when".
 *
 * States: new → accepted → in_progress ⇄ awaiting_client → delivered →
 * completed, with cancelled/refunded as the off-ramps.
 */

export const DOC_STATES = [
  'new', 'accepted', 'in_progress', 'awaiting_client',
  'delivered', 'completed', 'cancelled', 'refunded',
] as const
export type DocStatus = (typeof DOC_STATES)[number]

/** Allowed forward moves. Anything not listed is refused. */
const TRANSITIONS: Record<DocStatus, DocStatus[]> = {
  new:             ['accepted', 'cancelled'],
  accepted:        ['in_progress', 'cancelled'],
  in_progress:     ['awaiting_client', 'delivered', 'cancelled'],
  awaiting_client: ['in_progress', 'delivered', 'cancelled'],
  delivered:       ['completed', 'in_progress', 'cancelled'], // in_progress == a revision
  completed:       [],
  cancelled:       ['refunded'],
  refunded:        [],
}

export function canTransition(from: DocStatus, to: DocStatus): boolean {
  return (TRANSITIONS[from] ?? []).includes(to)
}

/** A terminal state accepts no further moves. */
export function isTerminal(status: DocStatus): boolean {
  return (TRANSITIONS[status] ?? []).length === 0
}

// ── Acceptance window ─────────────────────────────────────────────────────────

/** The lawyer has 48 hours to accept, else the order auto-cancels + refunds. */
export const ACCEPT_WINDOW_MS = 48 * 60 * 60 * 1000

export function acceptDeadlineMs(createdAtMs: number): number {
  return createdAtMs + ACCEPT_WINDOW_MS
}

/** True when a still-unaccepted ('new') order has run past its 48h window. */
export function isAcceptanceExpired(createdAtMs: number, now: number = Date.now()): boolean {
  if (!Number.isFinite(createdAtMs)) return false
  return now > acceptDeadlineMs(createdAtMs)
}

// ── Who may cancel ────────────────────────────────────────────────────────────

/** The client can cancel for a full refund only BEFORE the lawyer accepts. */
export function canClientCancel(status: DocStatus): boolean {
  return status === 'new'
}

/** After acceptance, only an admin may cancel/refund; never a settled order. */
export function canAdminCancel(status: DocStatus): boolean {
  return ['new', 'accepted', 'in_progress', 'awaiting_client', 'delivered'].includes(status)
}

// ── Revisions ─────────────────────────────────────────────────────────────────

export const MAX_REVISIONS = 2

/** A revision is a move from `delivered` back to work, capped at two. */
export function canRequestRevision(status: DocStatus, revisionCount: number): boolean {
  return status === 'delivered' && revisionCount < MAX_REVISIONS
}

// ── Rating ────────────────────────────────────────────────────────────────────

/** The client may rate once the order is delivered or completed. */
export function canRate(status: DocStatus): boolean {
  return status === 'delivered' || status === 'completed'
}

// ── Deliverables ──────────────────────────────────────────────────────────────

/** PDF / JPG / PNG only. */
export const ALLOWED_DELIVERABLE_MIME = new Set([
  'application/pdf', 'image/jpeg', 'image/jpg', 'image/png',
])
/** 15 MB per file. */
export const MAX_DELIVERABLE_BYTES = 15 * 1024 * 1024

export function isAllowedDeliverable(mime: string, sizeBytes: number): boolean {
  return ALLOWED_DELIVERABLE_MIME.has((mime ?? '').toLowerCase())
    && Number.isInteger(sizeBytes) && sizeBytes > 0 && sizeBytes <= MAX_DELIVERABLE_BYTES
}

// ── In-order call ─────────────────────────────────────────────────────────────

/** First 15 minutes of in-order calls are free (config). */
export const FREE_CALL_SECONDS = 15 * 60

/** Seconds of a call that are billable (beyond the free allowance). */
export function billableCallSeconds(totalSeconds: number): number {
  if (!Number.isFinite(totalSeconds) || totalSeconds <= FREE_CALL_SECONDS) return 0
  return Math.ceil(totalSeconds - FREE_CALL_SECONDS)
}

// ── Masking escalation ────────────────────────────────────────────────────────

/** Flag the user to an admin once they have made this many masking attempts. */
export const MASK_FLAG_THRESHOLD = 3

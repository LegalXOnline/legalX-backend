/**
 * What a lawyer may ask for on an order beyond its price, and when an admin should
 * look at how often clients say no.
 *
 * Two paid add-ons at most, each in its own slot with its own cap. The database
 * decides (order_addon_request, order_quote_cap_paise); this is the same rule for the
 * screens, and a test holds the two together.
 */

/** Percent of the order's price, by slot. */
export const ADDON_SLOT_CAPS = [75, 50] as const

/** The most the add-on in this slot (1 or 2) may cost. */
export function addonCapPaise(slot: number, basePaise: number): number {
  return Math.floor(basePaise * (ADDON_SLOT_CAPS[slot - 1] ?? 0) / 100)
}

/** What was paid for the work: the price, and the difference paid for a dearer lawyer. */
export const orderBasePaise = (o: { price_snapshot_paise?: number | null; offer_extra_paise?: number | null }): number =>
  Number(o.price_snapshot_paise ?? 0) + Number(o.offer_extra_paise ?? 0)

/** A revision past the free ones may cost up to the order's price. */
export const revisionCapPaise = (basePaise: number): number => basePaise

export interface AddonSlot {
  slot: number
  maxPaise: number
  /** 'locked' until the one before it is used. */
  state: 'open' | 'locked' | 'used'
  addonId: string | null
}

/** Accepted and declined requests both use a slot; a withdrawn one gives it back. */
export function addonSlots(basePaise: number, addons: { id: string; kind: string; slot: number | null; status: string }[]): AddonSlot[] {
  const standing = addons.filter(a => a.kind === 'addon' && a.status !== 'cancelled')
  let opened = standing.length >= ADDON_SLOT_CAPS.length
  return ADDON_SLOT_CAPS.map((_, i) => {
    const slot = i + 1
    const addon = standing.find(a => a.slot === slot)
    const state = addon || standing.length >= ADDON_SLOT_CAPS.length ? 'used' : opened ? 'locked' : 'open'
    if (state === 'open') opened = true
    return { slot, maxPaise: addonCapPaise(slot, basePaise), state, addonId: addon?.id ?? null }
  })
}

/** How far back the declines page looks. */
export const DECLINE_WINDOW_DAYS = 30

/** Worth a look, no more: more than 40% declined, or more than five of them. */
export function declineStats(sent: number, declined: number): { rate: number; flagged: boolean } {
  const rate = sent > 0 ? declined / sent : 0
  return { rate, flagged: rate > 0.4 || declined > 5 }
}

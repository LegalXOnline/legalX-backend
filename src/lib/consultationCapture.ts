import { errorInfo } from './errorInfo'

/**
 * Taking the money for a card-paid consultation, once it has been settled.
 *
 * The database cannot call Razorpay, so this happens after the consultation is
 * closed — and the advocate's earnings are only written by `record(true)`, when
 * the card has really been charged. Dependencies are passed in so every order
 * of failure can be tested without a gateway.
 */
export interface CaptureDeps {
  paymentStatus: () => Promise<string>
  capture: (amountPaise: number) => Promise<unknown>
  record: (captured: boolean) => Promise<void>
  log: (info: { code?: string; message: string }) => void
}

/** 'retry' means nothing was decided: ask again and it carries on from here. */
export type CaptureOutcome = 'captured' | 'failed' | 'retry'

/** A 4xx is Razorpay's answer. Anything else is not knowing. */
function isRefusal(err: unknown): boolean {
  const status = (err as { statusCode?: unknown } | null)?.statusCode
  return typeof status === 'number' && status >= 400 && status < 500 && status !== 429 && status !== 401
}

export async function captureConsultationPayment(deps: CaptureDeps, amountPaise: number): Promise<CaptureOutcome> {
  try {
    const status = await deps.paymentStatus()
    if (status === 'authorized' && amountPaise > 0) {
      try {
        await deps.capture(amountPaise)
      } catch (err) {
        deps.log(errorInfo(err))
        // The hang-up and Agora's webhook can both be here, and the loser is
        // told "already captured". Ask what is true before believing a failure.
        if (await deps.paymentStatus() !== 'captured') {
          if (!isRefusal(err)) return 'retry'
          await deps.record(false)
          return 'failed'
        }
      }
    } else if (status !== 'captured') {
      await deps.record(false)
      return 'failed'
    }
    await deps.record(true)
    return 'captured'
  } catch (err) {
    deps.log(errorInfo(err))
    return 'retry'
  }
}

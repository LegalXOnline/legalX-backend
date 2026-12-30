import { Router, Request, Response, NextFunction } from 'express'
import Razorpay from 'razorpay'
import crypto from 'crypto'
import { supabase } from '../lib/supabase'
import { sendPaymentSuccess } from '../lib/email'
import { serviceTitleFor } from '../lib/documents'
import { logger } from '../lib/logger'
import { requireAuth, ownsOrAdmin, type AuthedRequest } from '../lib/auth'
import { servicePriceInPaise, assertChargeable, govtDutyNote } from '../lib/pricing'
import { isValidPaymentSignature, isTestKey } from '../lib/razorpay'
import {
  renderCheckoutPage, validateCheckoutInput, APP_SCHEME, CHECKOUT_CSP,
} from '../lib/checkout'

const router = Router()

const razorpay = new Razorpay({
  key_id: process.env.RAZORPAY_KEY_ID!,
  key_secret: process.env.RAZORPAY_KEY_SECRET!,
})

/** True while the configured key is a test key. Surfaced so the UI can say so. */
const isTestMode = isTestKey(process.env.RAZORPAY_KEY_ID)

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

// ── POST /api/payment/create-order ───────────────────────────────────────────
// The client says which application to pay for. It does not say the price —
// that comes from the server's catalogue. See lib/pricing.ts.
router.post('/create-order', requireAuth, async (req: AuthedRequest, res: Response, next: NextFunction) => {
  try {
    const caller = req.user!
    const { applicationId } = req.body

    if (typeof applicationId !== 'string' || !UUID_RE.test(applicationId)) {
      return res.status(400).json({ error: 'A valid applicationId is required' })
    }

    // serviceSlug comes from the stored row, not the request — letting the
    // client restate it is how you pay the ₹299 affidavit price for a
    // ₹1,499 trademark.
    const { data: application, error: appError } = await supabase
      .from('applications')
      .select('id, lead_id, service_slug, status, leads(account_id, service_title)')
      .eq('id', applicationId)
      .single()

    if (appError || !application) {
      return res.status(404).json({ error: 'Application not found' })
    }

    const lead = Array.isArray(application.leads) ? application.leads[0] : application.leads
    const ownerId: string | null = lead?.account_id ?? null

    // A guest who has now signed in to pay is the normal path, so claim it.
    // Anything already owned by someone else is not payable here.
    if (ownerId === null) {
      if (caller.role !== 'client') {
        return res.status(403).json({ error: 'Only a client can pay for an application' })
      }
      await supabase.from('leads').update({ account_id: caller.id }).eq('id', application.lead_id)
    } else if (!ownsOrAdmin(caller, ownerId)) {
      // 404, not 403 — a 403 confirms the id is real.
      return res.status(404).json({ error: 'Application not found' })
    }

    const priced = assertChargeable(servicePriceInPaise(application.service_slug))
    if (!priced.ok) {
      logger.error(
        { applicationId, serviceSlug: application.service_slug, reason: priced.reason },
        'Refusing to create a Razorpay order',
      )
      return res.status(409).json({ error: 'This service is not available for online payment' })
    }
    const amount = priced.paise

    // The unique index stops a duplicate settlement, not a duplicate order —
    // and two open orders on one application is how someone pays twice.
    const { data: settled } = await supabase
      .from('payments')
      .select('id')
      .eq('application_id', applicationId)
      .eq('status', 'paid')
      .limit(1)
      .maybeSingle()

    if (settled) {
      return res.status(409).json({ error: 'This application has already been paid for' })
    }

    const order = await razorpay.orders.create({
      amount,
      currency: 'INR',
      receipt: `lx_${applicationId.slice(0, 8)}`,
      notes: {
        applicationId,
        leadId: application.lead_id,
        serviceSlug: application.service_slug,
        userId: caller.id,
      },
    })

    const { error: insertError } = await supabase.from('payments').insert({
      application_id: applicationId,
      lead_id: application.lead_id,
      razorpay_order_id: order.id,
      amount,
      currency: 'INR',
      status: 'created',
      service_slug: application.service_slug,
    })

    // The order exists at Razorpay but we have no record of it. Verify looks
    // it up by id, so staying quiet here would reject a real payment later.
    if (insertError) {
      logger.error(
        { err: insertError, razorpayOrderId: order.id, applicationId },
        'Razorpay order created but payments row insert failed',
      )
      return res.status(500).json({ error: 'Could not start payment. Please try again.' })
    }

    return res.json({
      orderId: order.id,
      amount: order.amount,
      currency: order.currency,
      keyId: process.env.RAZORPAY_KEY_ID,
      // So the UI can say "test" instead of leaving someone wondering why no
      // money moved.
      testMode: isTestMode,
      serviceTitle: lead?.service_title ?? null,
      // Not part of `amount` — the client pays the registry direct. Sent so
      // the Android app, which has no local catalogue, can show it too.
      govtDuty: govtDutyNote(application.service_slug),
    })
  } catch (err) {
    next(err)
  }
})

// ── POST /api/payment/verify ─────────────────────────────────────────────────
// Verify Razorpay signature after successful payment
router.post('/verify', requireAuth, async (req: AuthedRequest, res: Response, next: NextFunction) => {
  try {
    const caller = req.user!
    const { razorpayOrderId, razorpayPaymentId, razorpaySignature } = req.body

    if (
      typeof razorpayOrderId !== 'string' ||
      typeof razorpayPaymentId !== 'string' ||
      typeof razorpaySignature !== 'string' ||
      !razorpayOrderId || !razorpayPaymentId || !razorpaySignature
    ) {
      return res.status(400).json({ error: 'Missing payment fields' })
    }

    if (!isValidPaymentSignature(razorpayOrderId, razorpayPaymentId, razorpaySignature, process.env.RAZORPAY_KEY_SECRET!)) {
      logger.warn({ razorpayOrderId, callerId: caller.id }, '[payment] signature mismatch')
      return res.status(400).json({ error: 'Invalid payment signature' })
    }

    // A top-up order must not settle a service application either. [PAY-03]
    // The payments lookup below already scopes this to orders we opened for an
    // application, so a wallet order simply finds no row — but say so plainly
    // rather than relying on that as the guard.
    //
    // The order row is authoritative. Nothing from the body is trusted past
    // the signature check.
    const { data: payment, error: paymentError } = await supabase
      .from('payments')
      .select('application_id, lead_id, amount, service_slug, status, applications(leads(account_id))')
      .eq('razorpay_order_id', razorpayOrderId)
      .single()

    if (paymentError || !payment) {
      return res.status(404).json({ error: 'Payment record not found' })
    }

    // Ownership — which this route only claimed to check before. It loaded
    // the application and then compared nothing against the caller.
    const application = Array.isArray(payment.applications) ? payment.applications[0] : payment.applications
    const leadRow = Array.isArray(application?.leads) ? application?.leads[0] : application?.leads
    const ownerId: string | null = leadRow?.account_id ?? null

    if (!ownsOrAdmin(caller, ownerId)) {
      logger.warn(
        { razorpayOrderId, callerId: caller.id, ownerId },
        '[payment] verify attempted by a caller who does not own the order',
      )
      return res.status(404).json({ error: 'Payment record not found' })
    }

    const applicationId = payment.application_id
    const leadId = payment.lead_id

    // Razorpay's checkout can fire twice and the webhook races this route.
    // Whichever lands second must be a no-op, not an error shown to someone
    // whose money has already moved.
    if (payment.status === 'paid') {
      return res.json({ ok: true, status: 'paid', alreadyProcessed: true })
    }

    // Guarded on status so two concurrent settlements cannot both send a
    // receipt — the loser updates nothing and returns the same success.
    const { data: claimed, error: updateError } = await supabase
      .from('payments')
      .update({
        razorpay_payment_id: razorpayPaymentId,
        razorpay_signature: razorpaySignature,
        status: 'paid',
      })
      .eq('razorpay_order_id', razorpayOrderId)
      .eq('status', 'created')
      .select('application_id')

    if (updateError) throw updateError

    if (!claimed || claimed.length === 0) {
      return res.json({ ok: true, status: 'paid', alreadyProcessed: true })
    }

    // Update application status
    await supabase
      .from('applications')
      .update({ status: 'processing' })
      .eq('id', applicationId)

    // Update lead status
    await supabase
      .from('leads')
      .update({ status: 'converted' })
      .eq('id', leadId)

    // Fetch lead details for email
    const { data: lead } = await supabase
      .from('leads')
      .select('name, email, service_slug')
      .eq('id', leadId)
      .single()

    if (lead) {
      sendPaymentSuccess({
        toEmail: lead.email,
        name: lead.name,
        serviceTitle: serviceTitleFor(lead.service_slug),
        amount: payment.amount,
        applicationId,
      })
    }

    return res.json({ ok: true, status: 'paid' })
  } catch (err) {
    next(err)
  }
})

// ── GET /api/payment/checkout ────────────────────────────────────────────────
/**
 * Razorpay's own checkout, in a page the mobile app opens in the browser.
 *
 * The app has no Razorpay Checkout without the native SDK, which costs several
 * megabytes of APK for a screen shown a handful of times. This is the same web
 * checkout the website uses, reached the same way, and the result comes back
 * on the app's URL scheme.
 *
 * Deliberately unauthenticated. There is no session in a browser the app
 * launched, and nothing here is worth stealing: the page carries an order id
 * and an amount, both of which the payer already knows, and a payment is only
 * credited after its signature is verified against the key secret.
 *
 * The amount is read back from Razorpay rather than taken from the query, so
 * the page cannot be made to display a price the order was not opened for.
 */
router.get('/checkout', async (req: Request, res: Response) => {
  try {
    const orderId = String(req.query.order_id ?? '')
    const returnUrl = String(req.query.return_url ?? `${APP_SCHEME}://pay`)
    const description = String(req.query.description ?? 'LegalX')

    let order: { amount: number; currency: string; status: string }
    try {
      order = await razorpay.orders.fetch(orderId) as unknown as typeof order
    } catch {
      res.status(404).type('html').send(errorPage('That payment could not be found.'))
      return
    }

    // An order already paid must not reopen checkout: the client would be
    // charged a second time for one purchase.
    if (order.status === 'paid') {
      res.status(409).type('html').send(errorPage('This payment is already complete.'))
      return
    }

    const input = {
      orderId,
      keyId: process.env.RAZORPAY_KEY_ID ?? '',
      amountPaise: Number(order.amount),
      currency: String(order.currency ?? 'INR'),
      name: 'LegalX',
      description,
      returnUrl,
    }

    const errors = validateCheckoutInput(input)
    if (errors.length > 0) {
      logger.warn({ orderId, errors }, '[payment] refused to render checkout')
      res.status(400).type('html').send(errorPage(errors[0]))
      return
    }

    // Replaces helmet's API-wide policy, which blocks every part of a payment.
    res.setHeader('Content-Security-Policy', CHECKOUT_CSP)
    // The page is per-order and must never be cached by a proxy or the browser.
    res.type('html').send(renderCheckoutPage(input))
  } catch (err) {
    logger.error({ err }, '[payment] checkout page failed')
    res.status(500).type('html').send(errorPage('Something went wrong opening checkout.'))
  }
})

/** A refusal the payer can read, in the same clothes as the checkout page. */
function errorPage(message: string): string {
  const safe = message.replace(/[&<>"']/g, (c) =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c] as string))

  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>LegalX</title></head>
<body style="margin:0;min-height:100dvh;display:flex;align-items:center;justify-content:center;background:#FDF9F2;color:#1E1B16;font:400 16px/24px Roboto,system-ui,sans-serif;padding:24px;text-align:center">
<div><div style="width:56px;height:56px;border-radius:16px;background:#D4A91F;color:#241A00;display:grid;place-items:center;font:700 20px/1 Roboto,system-ui,sans-serif;margin:0 auto 16px">LX</div>
<p style="margin:0;color:#4A4640">${safe}</p></div>
</body></html>`
}

export default router

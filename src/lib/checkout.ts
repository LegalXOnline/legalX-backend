/**
 * The hosted checkout page the mobile app opens.
 *
 * React Native has no Razorpay Checkout of its own without the native SDK,
 * which costs several megabytes of APK for a screen shown a handful of times.
 * Instead the app opens this page in the system browser, Razorpay's own web
 * checkout runs in it, and the result comes back on the app's URL scheme.
 *
 * Nothing here is trusted: the page only carries an order id and a display
 * amount, and the payment is proven afterwards by verifying the signature
 * against the key secret, which never leaves the server.
 */

/**
 * The page's own Content-Security-Policy.
 *
 * helmet's default applies to the whole API and is right for every JSON route:
 * script-src 'self', no frames, no outside connections. On this one page it
 * blocked everything the payment needs — Razorpay's checkout.js, the inline
 * script that configures it, the iframe checkout runs in, and the calls it
 * makes — so the page rendered "Opening secure checkout..." and then sat
 * there. That is what "payment is not connected" looked like.
 *
 * Each directive is here because a payment method needs it:
 *
 *   script-src   checkout.js, and the inline block that configures it
 *   frame-src    checkout itself is an iframe on Razorpay's origin
 *   connect-src  method lists, UPI QR polling, telemetry
 *   form-action  netbanking hands off to the bank, and a 3-D Secure card
 *                posts to the issuer — https: because the issuing banks
 *                cannot be enumerated
 *   img-src      bank and wallet logos
 *
 * 'unsafe-inline' is what Razorpay documents, and the page carries no
 * untrusted content to exploit with it: the order id is matched against a
 * strict pattern and every other value is escaped before it is written.
 */
const RAZORPAY = 'https://*.razorpay.com https://*.rzp.io'

export const CHECKOUT_CSP = [
  "default-src 'self'",
  `script-src 'self' 'unsafe-inline' ${RAZORPAY}`,
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: https:",
  "font-src 'self' https: data:",
  `connect-src 'self' ${RAZORPAY}`,
  `frame-src ${RAZORPAY}`,
  `form-action 'self' ${RAZORPAY} https:`,
  "base-uri 'self'",
  "object-src 'none'",
  // No fallback to default-src, so replacing helmet's header would have
  // dropped it and left a payment page anyone could frame.
  "frame-ancestors 'none'",
].join('; ')

/** Razorpay order ids look like order_ followed by base-62. */
const ORDER_ID = /^order_[A-Za-z0-9]{6,32}$/

/**
 * The app's own scheme, and only it.
 *
 * Matching any scheme would make this an open redirect: Razorpay hands the
 * payment id and signature to whatever URL this page is told to leave for, so
 * an https destination here would hand a real payment result to a stranger.
 * No query string either — the outcome is appended by returnTo().
 */
export const APP_SCHEME = 'legalx'
const RETURN_URL = new RegExp(`^${APP_SCHEME}://[A-Za-z0-9._~\\-]*(?:/[A-Za-z0-9._~\\-]+)*/?$`)

export interface CheckoutPageInput {
  orderId: string
  keyId: string
  amountPaise: number
  currency: string
  /** Shown in Razorpay's own header. */
  name: string
  description: string
  /** Where the browser is sent when checkout finishes, succeeds or not. */
  returnUrl: string
  prefill?: { name?: string; email?: string; contact?: string }
}

export function validateCheckoutInput(input: CheckoutPageInput): string[] {
  const errors: string[] = []

  if (!ORDER_ID.test(input.orderId)) errors.push('Invalid order id.')
  if (!input.keyId) errors.push('Payment is not configured.')
  if (!Number.isInteger(input.amountPaise) || input.amountPaise <= 0) {
    errors.push('Invalid amount.')
  }
  if (!RETURN_URL.test(input.returnUrl)) errors.push('Invalid return URL.')

  return errors
}

/**
 * Escapes a value for embedding inside a <script> block.
 *
 * JSON.stringify alone is not enough: a string containing "</script>" would
 * close the block early, and U+2028/U+2029 are literal line terminators in
 * JavaScript but legal inside a JSON string.
 */
export function jsLiteral(value: unknown): string {
  return JSON.stringify(value ?? null)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029')
}

/** Escapes a value for embedding in HTML text or an attribute. */
export function htmlEscape(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

/** The return URL the app is sent to, with the outcome attached. */
export function returnTo(
  base: string,
  params: Record<string, string | undefined>,
): string {
  const query = Object.entries(params)
    .filter(([, v]) => v != null && v !== '')
    .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v as string)}`)
    .join('&')

  return query ? `${base}?${query}` : base
}

export function renderCheckoutPage(input: CheckoutPageInput): string {
  const rupees = (input.amountPaise / 100).toLocaleString('en-IN', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })

  // Every interpolation below is either escaped or a number we produced.
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<title>LegalX — Payment</title>
<style>
  :root { color-scheme: light }
  body {
    margin: 0; min-height: 100dvh;
    display: flex; align-items: center; justify-content: center;
    background: #FDF9F2; color: #1E1B16;
    font: 400 16px/24px Roboto, system-ui, -apple-system, sans-serif;
    padding: 24px; box-sizing: border-box; text-align: center;
  }
  .card { max-width: 360px; display: grid; gap: 8px; justify-items: center }
  .mark {
    width: 56px; height: 56px; border-radius: 16px; background: #D4A91F;
    color: #241A00; display: grid; place-items: center;
    font: 700 20px/1 Roboto, system-ui, sans-serif; margin-bottom: 8px;
  }
  h1 { margin: 0; font: 700 22px/28px Roboto, system-ui, sans-serif }
  p { margin: 0; color: #4A4640; font-size: 14px; line-height: 20px }
  .amount { font: 700 28px/36px Roboto, system-ui, sans-serif; margin: 4px 0 }
  button {
    margin-top: 16px; min-height: 48px; padding: 0 24px; border: 0;
    border-radius: 999px; background: #D4A91F; color: #241A00;
    font: 500 14px/20px Roboto, system-ui, sans-serif; cursor: pointer;
  }
</style>
</head>
<body>
<div class="card">
  <div class="mark">LX</div>
  <h1>${htmlEscape(input.name)}</h1>
  <div class="amount">₹${htmlEscape(rupees)}</div>
  <p id="status">Opening secure checkout…</p>
  <button id="retry" type="button" hidden>Open checkout</button>
</div>

<script src="https://checkout.razorpay.com/v1/checkout.js"></script>
<script>
(function () {
  var RETURN = ${jsLiteral(input.returnUrl)};
  var status = document.getElementById('status');
  var retry = document.getElementById('retry');
  var done = false;

  function leave(params) {
    if (done) return;
    done = true;
    var q = Object.keys(params)
      .filter(function (k) { return params[k] != null && params[k] !== ''; })
      .map(function (k) { return encodeURIComponent(k) + '=' + encodeURIComponent(params[k]); })
      .join('&');
    // replace, not assign: back from the app must not re-open checkout.
    window.location.replace(q ? RETURN + '?' + q : RETURN);
  }

  function open() {
    retry.hidden = true;
    status.textContent = 'Opening secure checkout…';

    var rzp = new Razorpay({
      key: ${jsLiteral(input.keyId)},
      order_id: ${jsLiteral(input.orderId)},
      amount: ${input.amountPaise},
      currency: ${jsLiteral(input.currency)},
      name: ${jsLiteral(input.name)},
      description: ${jsLiteral(input.description)},
      prefill: ${jsLiteral(input.prefill ?? {})},
      theme: { color: '#D4A91F' },
      handler: function (r) {
        leave({
          status: 'ok',
          order_id: r.razorpay_order_id,
          payment_id: r.razorpay_payment_id,
          signature: r.razorpay_signature
        });
      },
      modal: {
        ondismiss: function () {
          // Not an error. The client closed it, and may well try again.
          leave({ status: 'cancelled' });
        }
      }
    });

    rzp.on('payment.failed', function (e) {
      leave({
        status: 'failed',
        reason: (e && e.error && e.error.description) || 'Payment failed'
      });
    });

    rzp.open();
  }

  retry.addEventListener('click', open);

  if (typeof Razorpay !== 'function') {
    // checkout.js did not load — offline, or the CDN is blocked. Say so
    // rather than leaving a page that does nothing.
    status.textContent = 'Could not reach the payment provider. Check your connection.';
    retry.hidden = false;
    return;
  }

  open();
})();
</script>
</body>
</html>`
}

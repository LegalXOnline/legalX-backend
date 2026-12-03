import { test, describe } from 'node:test'
import assert from 'node:assert/strict'

import {
  validateCheckoutInput, jsLiteral, htmlEscape, returnTo, renderCheckoutPage,
  CHECKOUT_CSP,
  type CheckoutPageInput,
} from './checkout'

function input(over: Partial<CheckoutPageInput> = {}): CheckoutPageInput {
  return {
    orderId: 'order_U4iPenNrnRVpt1',
    keyId: 'rzp_test_abcdef123456',
    amountPaise: 50_000,
    currency: 'INR',
    name: 'LegalX',
    description: 'LX Coins top-up',
    returnUrl: 'legalx://pay',
    ...over,
  }
}

describe('validating what the page is asked to render', () => {
  test('a well-formed request passes', () => {
    assert.deepEqual(validateCheckoutInput(input()), [])
  })

  test('only real Razorpay order ids are accepted', () => {
    for (const orderId of ['', 'order_', 'pay_abc123456', 'order_<script>', 'abc']) {
      assert.ok(validateCheckoutInput(input({ orderId })).length > 0, orderId)
    }
  })

  test('the return URL must be a scheme we could have issued', () => {
    // An open redirect here would send a payment result to someone else.
    for (const returnUrl of [
      'https://evil.example/steal',
      'javascript:alert(1)',
      '//evil.example',
      'legalx://pay?x=1',
      '',
    ]) {
      assert.ok(validateCheckoutInput(input({ returnUrl })).length > 0, returnUrl)
    }
  })

  test('the app scheme is accepted', () => {
    assert.deepEqual(validateCheckoutInput(input({ returnUrl: 'legalx://pay' })), [])
    assert.deepEqual(validateCheckoutInput(input({ returnUrl: 'legalx://payment/return' })), [])
  })

  test('a zero or fractional amount is refused', () => {
    for (const amountPaise of [0, -100, 1.5, Number.NaN]) {
      assert.ok(validateCheckoutInput(input({ amountPaise })).length > 0, String(amountPaise))
    }
  })

  test('an unconfigured key is refused rather than rendered blank', () => {
    assert.ok(validateCheckoutInput(input({ keyId: '' })).length > 0)
  })
})

describe('escaping values into the page', () => {
  test('a closing script tag cannot break out of the block', () => {
    const out = jsLiteral('</script><script>alert(1)</script>')
    assert.ok(!out.includes('</script>'))
    assert.ok(out.includes('\\u003c'))
  })

  test('line separators that are legal in JSON but not in JS are escaped', () => {
    const out = jsLiteral('a\u2028b\u2029c')
    assert.ok(!out.includes('\u2028'))
    assert.ok(!out.includes('\u2029'))
  })

  test('the escaped value still parses back to the original', () => {
    for (const v of ['plain', 'with "quotes"', 'ampersand & co', 'order_abc123']) {
      assert.equal(JSON.parse(jsLiteral(v).replace(/\\u003c/g, '<').replace(/\\u003e/g, '>').replace(/\\u0026/g, '&')), v)
    }
  })

  test('html escaping covers every character that can change markup', () => {
    assert.equal(htmlEscape(`<a href="x" title='y'>&</a>`),
      '&lt;a href=&quot;x&quot; title=&#39;y&#39;&gt;&amp;&lt;/a&gt;')
  })
})

describe('the return URL', () => {
  test('carries the outcome as query parameters', () => {
    const url = returnTo('legalx://pay', { status: 'ok', order_id: 'order_1' })
    assert.equal(url, 'legalx://pay?status=ok&order_id=order_1')
  })

  test('empty and missing values are left out rather than sent blank', () => {
    assert.equal(returnTo('legalx://pay', { status: 'cancelled', reason: '', other: undefined }),
      'legalx://pay?status=cancelled')
  })

  test('values are encoded, so a reason cannot add parameters', () => {
    const url = returnTo('legalx://pay', { status: 'failed', reason: 'a&status=ok' })
    assert.ok(url.endsWith('reason=a%26status%3Dok'))
    assert.equal(url.match(/status=/g)?.length, 1)
  })

  test('no parameters means the bare URL', () => {
    assert.equal(returnTo('legalx://pay', {}), 'legalx://pay')
  })
})

describe('the rendered page', () => {
  test('carries the order and key it was given', () => {
    const html = renderCheckoutPage(input())
    assert.ok(html.includes('order_U4iPenNrnRVpt1'))
    assert.ok(html.includes('rzp_test_abcdef123456'))
  })

  test('never contains the key secret, whatever it is passed', () => {
    // There is no field for it, and that is the point.
    const html = renderCheckoutPage(input())
    assert.ok(!/key_secret|secret/i.test(html))
  })

  test('a hostile display name cannot inject markup', () => {
    const html = renderCheckoutPage(input({
      name: '<img src=x onerror=alert(1)>',
      description: '</script><script>alert(2)</script>',
    }))
    assert.ok(!html.includes('<img src=x'))
    assert.ok(!html.includes('<script>alert(2)'))
  })

  test('shows the amount in rupees, not paise', () => {
    assert.ok(renderCheckoutPage(input({ amountPaise: 50_000 })).includes('500.00'))
  })

  test('handles success, dismissal and failure', () => {
    const html = renderCheckoutPage(input())
    assert.ok(html.includes("status: 'ok'"))
    assert.ok(html.includes("status: 'cancelled'"))
    assert.ok(html.includes("status: 'failed'"))
  })

  test('replaces rather than pushes, so back does not re-open checkout', () => {
    assert.ok(renderCheckoutPage(input()).includes('window.location.replace'))
  })
})

describe('the page lets Razorpay run', () => {
  const directive = (name: string) =>
    CHECKOUT_CSP.split('; ').find((d) => d.startsWith(`${name} `)) ?? ''

  test('checkout.js may load, and the inline block that configures it', () => {
    // helmet's API-wide default is script-src 'self', which blocked both and
    // left the page sitting on "Opening secure checkout...".
    const src = directive('script-src')
    assert.match(src, /razorpay\.com/)
    assert.match(src, /'unsafe-inline'/)
  })

  test('checkout itself can open — it is an iframe on their origin', () => {
    assert.match(directive('frame-src'), /razorpay\.com/)
  })

  test('it can reach Razorpay for method lists and UPI QR polling', () => {
    assert.match(directive('connect-src'), /razorpay\.com/)
  })

  test('netbanking and 3-D Secure cards can post to the bank', () => {
    // The leg that ends a card or netbanking payment is a form submission to
    // a host we cannot name in advance.
    const action = directive('form-action')
    assert.match(action, /razorpay\.com/)
    assert.match(action, /https:/)
  })

  test('rzp.io is allowed too — QR and UPI intent are served from it', () => {
    for (const name of ['script-src', 'frame-src', 'connect-src', 'form-action']) {
      assert.match(directive(name), /rzp\.io/, name)
    }
  })

  test('it is still a locked-down page otherwise', () => {
    assert.match(CHECKOUT_CSP, /default-src 'self'/)
    assert.match(CHECKOUT_CSP, /object-src 'none'/)
    assert.match(CHECKOUT_CSP, /base-uri 'self'/)
  })

  test('nobody can frame the payment page', () => {
    // frame-ancestors does not fall back to default-src, so overriding
    // helmet's header would silently have dropped this.
    assert.match(CHECKOUT_CSP, /frame-ancestors 'none'/)
  })
})

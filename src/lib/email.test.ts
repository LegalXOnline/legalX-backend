/** BUG-018: whatever a person typed reaches an email as text, never as markup. */
import { test } from 'node:test'
import assert from 'node:assert/strict'

process.env.RESEND_API_KEY = 're_test'
const EVIL = `"'><img src=x onerror=alert(1)>\r\nBcc: x@evil.example`

/** Every string in the arguments replaced, except addresses, which are validated on the way in. */
const poisoned = (shape: unknown): any =>
  typeof shape === 'string' ? (shape.includes('@') ? shape : EVIL)
    : Array.isArray(shape) ? shape.map(poisoned)
      : shape && typeof shape === 'object' ? Object.fromEntries(Object.entries(shape).map(([k, v]) => [k, poisoned(v)])) : shape

const to = 'to@example.com'
const CASES: Record<string, unknown[]> = {
  sendLeadAlert: [{ name: 'n', phone: 'p', email: to, serviceTitle: 's' }],
  sendUserConfirmation: [to, 'n', 's'],
  sendPaymentSuccess: [{ toEmail: to, name: 'n', serviceTitle: 's', amount: 100, applicationId: 'a' }],
  sendWelcomeEmail: [to, 'n', 'client'],
  sendLawyerApplicationEmail: [{ lawyerEmail: to, lawyerFirstName: 'n', lawyerLastName: 'l' }],
  sendDocumentsSubmittedAlert: [{ name: 'n', phone: 'p', email: to, serviceTitle: 's', applicationId: 'a' }],
  sendClientApplicationConfirmation: [{ to, name: 'n', serviceTitle: 's', applicationId: 'a' }],
  sendDocumentUploadedAlert: [{ clientName: 'n', clientEmail: to, serviceTitle: 's', docType: 'd', fileName: 'f', storagePath: 'p', signedUrl: 'u' }],
  sendLawyerOnboardingWelcome: [to, 'n'],
  sendProviderFailureAlert: [{ provider: 'p', reason: 'r', fallbackProvider: 'f' }],
  sendPasswordResetEmail: [to, 'c'],
  sendLawyerDocsSubmittedAdmin: [{ name: 'n', email: to, barState: 's', barNumber: 'b', enrolmentYear: 'y', signedUrls: { govt_id: 'u' }, lawyerId: 'l' }],
  sendLawyerDocsReceivedConfirmation: [to, 'n'],
  sendLawyerInfoRequest: [to, 'n', 'm'],
  sendLawyerApproved: [to, 'n'],
  sendLawyerRejected: [to, 'n', 'r'],
  sendSignupOtpEmail: [to, 'c', 'n'],
  sendSignupAttemptEmail: [to],
  sendContactFormEmail: [{ name: 'n', email: to, subject: 's', message: 'm' }],
  sendSupportTicketAlert: [{ id: 'i', name: 'n', category: 'c', subject: 's', description: 'd' }],
  sendContactFormConfirmation: [to, 'n'],
  sendOrderUpdate: [{ to, name: 'n', title: 't', message: 'm', link: 'l' }],
}

test('no template lets typed-in text become HTML or a second subject line', async () => {
  const sent: any[] = []
  const realFetch = globalThis.fetch
  globalThis.fetch = (async (_url: any, init: any) => { sent.push(JSON.parse(init.body)); return new Response('{"id":"1"}', { status: 200 }) }) as typeof fetch
  try {
    const email: Record<string, any> = await import('./email')
    const templates = Object.keys(email).filter(k => k.startsWith('send'))
    // A new template has to be added here, or this fails.
    assert.deepEqual(templates.filter(t => !(t in CASES)), [])
    const broken: string[] = []
    for (const [name, args] of Object.entries(CASES)) {
      if (!email[name]) { broken.push(`${name}: missing`); continue }
      sent.length = 0
      await email[name](...args.map(poisoned))
      if (!sent.length) broken.push(`${name}: sent nothing`)
      for (const e of sent) {
        if (/<img src=x/.test(e.html)) broken.push(`${name}: html`)
        if (/["']><|="[^"]*'>/.test(e.html.match(/(?:href|src)="[^>]*&gt;/)?.[0] ?? '')) broken.push(`${name}: attribute`)
        if (/[\r\n]/.test(e.subject)) broken.push(`${name}: subject`)
      }
    }
    assert.deepEqual(broken, [])
  } finally { globalThis.fetch = realFetch }
})

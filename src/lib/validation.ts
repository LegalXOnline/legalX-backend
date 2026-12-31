import { z } from 'zod'
import { Request, Response, NextFunction } from 'express'
import { MAX_ORDER_PAISE } from './pricing'
import { MAX_DELIVERABLE_FILES } from './documentOrderFlow'

export const leadCreateSchema = z.object({
  name: z.string().min(1).max(100).trim(),
  phone: z.string().regex(/^[6-9]\d{9}$/, 'Enter a valid 10-digit Indian phone number'),
  email: z.string().email().max(255).trim().optional().nullable(),
  serviceSlug: z.string().min(1).max(100),
  serviceTitle: z.string().min(1).max(200),
})

export const leadUpdateBodySchema = z.object({
  status: z.enum(['new', 'contacted', 'converted', 'dropped']),
})

export const leadIdParamSchema = z.object({
  id: z.string().uuid(),
})

export const applicationCreateSchema = z.object({
  leadId: z.string().uuid(),
  serviceSlug: z.string().min(1).max(100),
  formData: z.record(z.string(), z.unknown()),
})

export const applicationIdParamSchema = z.object({
  id: z.string().uuid(),
})

export const paymentCreateOrderSchema = z.object({
  applicationId: z.string().uuid(),
  leadId: z.string().uuid(),
  serviceSlug: z.string().min(1).max(100),
  amount: z.number().int().min(100),
})

export const paymentVerifySchema = z.object({
  razorpayOrderId: z.string().min(1),
  razorpayPaymentId: z.string().min(1),
  razorpaySignature: z.string().min(1),
})

/**
 * The single password policy: 8+ chars, one uppercase, one number.
 *
 * Used by BOTH signup and reset. They diverged before — signup accepted any
 * 8 characters while reset demanded uppercase and a digit, so new accounts
 * could hold passwords the platform would refuse to let them set again.
 * Keep these pointed at the same schema.
 *
 * Note this only applies going forward: accounts created under the old rule
 * keep their existing password until they next reset it.
 */
const strongPasswordSchema = z
  .string()
  .min(8, 'Password must be at least 8 characters')
  .max(128)
  .regex(/[A-Z]/, 'Password must contain an uppercase letter')
  .regex(/[0-9]/, 'Password must contain a number')

/**
 * Strict email validation — rejects bare strings like "123", "abc", or "no@domain".
 * Requires a proper user@domain.tld structure with a TLD of 2+ characters.
 * Zod's .email() covers the RFC basics; the regex tightens it against typo-domains.
 */
const strictEmailSchema = z
  .string()
  .email('Enter a valid email address')
  .max(255)
  .trim()
  .toLowerCase()
  .refine(
    (val) => /^[^\s@]+@[^\s@]+\.[a-zA-Z]{2,}$/.test(val),
    { message: 'Enter a valid email address (e.g. you@gmail.com)' }
  )

export const authSignupSchema = z.object({
  email: strictEmailSchema,
  password: strongPasswordSchema,
  firstName: z.string().min(1).max(50).trim(),
  lastName: z.string().min(1).max(50).trim(),
  role: z.enum(['client', 'lawyer']).default('client'),
})

/**
 * Step 1 of signup: request an OTP. Validates all fields up front so the user
 */
export const signupRequestOtpSchema = z.object({
  email: strictEmailSchema,
  password: strongPasswordSchema,
  firstName: z.string().min(1).max(50).trim(),
  lastName: z.string().min(1).max(50).trim(),
  role: z.enum(['client', 'lawyer']).default('client'),
})

/** Step 2 of signup: verify the OTP and create the account. */
export const signupVerifyOtpSchema = z.object({
  email: strictEmailSchema,
  otp: z.string().trim().regex(/^\d{6}$/, 'Enter the 6-digit code from your email'),
  password: strongPasswordSchema,
  firstName: z.string().min(1).max(50).trim(),
  lastName: z.string().min(1).max(50).trim(),
  role: z.enum(['client', 'lawyer']).default('client'),
})

// Login deliberately does NOT use the strong schema — existing users may hold
// weaker passwords, and rejecting them here would lock them out of the very
// flow that lets them upgrade.
export const authLoginSchema = z.object({
  email: z.string().email().max(255).trim().toLowerCase(),
  password: z.string().min(1).max(128),
})

export const authForgotPasswordSchema = z.object({
  email: z.string().email().max(255).trim().toLowerCase(),
  // Untrusted — checked against the origin allowlist before use.
  origin: z.string().max(255).optional(),
})

export const authResetPasswordSchema = z.object({
  email: z.string().email().max(255).trim().toLowerCase(),
  // Supabase currently issues 8-digit recovery codes, but MAILER_OTP_LENGTH is
  // configurable — accept the whole supported range so a dashboard change
  // cannot silently break resets.
  otp: z.string().trim().regex(/^\d{6,10}$/, 'Enter the code from your email'),
  password: strongPasswordSchema,
})

// ── Contact form ──────────────────────────────────────────────────────────────

export const contactFormSchema = z.object({
  name: z.string().min(1, 'Name is required').max(100).trim(),
  email: strictEmailSchema,
  subject: z.string().min(1, 'Subject is required').max(200).trim(),
  message: z.string().min(10, 'Message must be at least 10 characters').max(2000).trim(),
})

/**
 * Lawyer's own profile edits. Every field optional — the settings form sends a
 * partial update, and a missing key must mean "leave it alone" rather than
 * "clear it". Nothing here can change verification status: editing a rate is
 * not re-applying for approval.
 */
export const lawyerSettingsUpdateSchema = z.object({
  firstName: z.string().min(1).max(50).trim().optional(),
  lastName: z.string().min(1).max(50).trim().optional(),
  bio: z.string().max(3000).trim().nullable().optional(),
  firmName: z.string().max(150).trim().nullable().optional(),
  profilePhotoUrl: z.string().max(1000).trim().nullable().optional(),
  languages: z.array(z.string().max(40)).max(12).optional(),
  courtsPracticed: z.array(z.string().max(80)).max(20).optional(),
  linkedinUrl: z.string().max(300).trim().nullable().optional(),
  websiteUrl: z.string().max(300).trim().nullable().optional(),
  draftingEnabled: z.boolean().optional(),
  verificationEnabled: z.boolean().optional(),
  consultationTypes: z.array(z.enum(['chat', 'voice', 'video'])).max(3).optional(),
  // Floor of 25/min is platform policy; the ceiling stops a typo turning a
  // 30-rupee call into a 30,000-rupee one.
  feeChat: z.coerce.number().min(25).max(5000).optional(),
  feeVoice: z.coerce.number().min(25).max(5000).optional(),
  feeVideo: z.coerce.number().min(25).max(5000).optional(),
  upiId: z.string().max(100).trim().nullable().optional(),
  gstNumber: z.string().max(20).trim().nullable().optional(),
  // Its format is checked in the route, which knows what is already stored.
  panNumber: z.string().max(15).trim().toUpperCase().nullable().optional(),
  // The form sends these back as it was given them. They are read only so that
  // a change can be refused out loud: PUT /me/bank-details is where they change.
  bankAccountName: z.string().max(120).trim().nullable().optional(),
  bankIfsc: z.string().max(15).trim().nullable().optional(),
})

// ── Lawyer onboarding (G5) ────────────────────────────────────────────────────
/**
 * The onboarding POST used to accept whatever it was sent and log the user id
 * and environment in the clear. This schema is the gate: Indian identifier
 * formats are checked when present, core credentials are required, and
 * everything the handler reads is listed (validateBody strips the rest).
 */
const IFSC_RE = /^[A-Z]{4}0[A-Z0-9]{6}$/
const PAN_RE = /^[A-Z]{5}[0-9]{4}[A-Z]$/
/** Whether tax may be deducted at the lower rate on the strength of this PAN. */
export const isPan = (pan: unknown): pan is string => typeof pan === 'string' && PAN_RE.test(pan.trim().toUpperCase())
// 2 state digits, 10-char PAN, entity code, fixed 'Z', one check char.
const GSTIN_RE = /^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/
// A VPA: handle@psp, e.g. name@okhdfc.
const UPI_RE = /^[a-zA-Z0-9.\-_]{2,256}@[a-zA-Z]{2,64}$/
const ONBOARDING_MIN_ENROLMENT_YEAR = 1950

/** Treat '' / null as "not provided" (undefined), so an optional regex field
 * is not failed by an empty string the form sends for a skipped input. */
function optional<T extends z.ZodType>(schema: T) {
  return z.preprocess(v => (v === '' || v == null ? undefined : v), schema.optional())
}
/** Same, but trims and upper-cases first — for IFSC/PAN/GSTIN entered any case. */
function optionalUpper<T extends z.ZodType>(schema: T) {
  return z.preprocess(
    v => (v === '' || v == null ? undefined : (typeof v === 'string' ? v.trim().toUpperCase() : v)),
    schema.optional(),
  )
}

export const lawyerOnboardingSchema = z.object({
  // Page 1 — Credentials
  firstName: z.string().min(1).max(50).trim(),
  lastName: z.string().min(1).max(50).trim(),
  phone: optional(
    z.string().trim()
      .transform(v => v.replace(/[\s-]/g, '').replace(/^\+91/, ''))
      .pipe(z.string().regex(/^[6-9]\d{9}$/, 'Enter a 10-digit Indian mobile number')),
  ),
  barCouncilState: z.string().min(1).max(80).trim(),
  barCouncilNumber: z.string().min(1).max(60).trim(),
  enrolmentYear: z.coerce.number().int()
    .min(ONBOARDING_MIN_ENROLMENT_YEAR, 'Enter a valid enrolment year')
    .max(new Date().getFullYear(), 'Enrolment year cannot be in the future'),
  profilePhotoPath: optional(z.string().trim().max(500)),
  enrolmentCertPath: optional(z.string().trim().max(500)),
  barIdFrontPath: optional(z.string().trim().max(500)),
  barIdBackPath: optional(z.string().trim().max(500)),
  govtIdType: optional(z.string().trim().max(40)),
  govtIdPath: optional(z.string().trim().max(500)),
  // Page 2 — Profile
  bio: optional(z.string().trim().max(3000)),
  firmName: optional(z.string().trim().max(150)),
  linkedinUrl: optional(z.string().trim().url('Enter a valid LinkedIn URL').max(300)),
  websiteUrl: optional(z.string().trim().url('Enter a valid website URL').max(300)),
  languages: z.array(z.string().max(40)).max(12).optional(),
  courtsPracticed: z.array(z.string().max(80)).max(20).optional(),
  specializations: z.array(z.string().max(80)).max(20).optional(),
  primarySpecialization: optional(z.string().trim().max(80)),
  yearsExperience: z.coerce.number().int().min(0).max(70).optional(),
  // Page 3 — Services & Pricing
  consultationTypes: z.array(z.enum(['chat', 'voice', 'video'])).max(3).optional(),
  feeChat: z.coerce.number().min(25).max(5000).optional(),
  feeVoice: z.coerce.number().min(25).max(5000).optional(),
  feeVideo: z.coerce.number().min(25).max(5000).optional(),
  documentServices: z.array(z.string().max(60)).max(20).optional(),
  availabilitySlots: z.record(z.string(), z.unknown()).optional(),
  // Page 4 — Payout & Trust
  bankAccountNumber: optional(z.string().trim().regex(/^\d{9,18}$/, 'Account number must be 9 to 18 digits')),
  bankIfsc: optionalUpper(z.string().regex(IFSC_RE, 'Enter a valid IFSC like HDFC0001234')),
  bankName: optional(z.string().trim().max(120)),
  upiId: optional(z.string().trim().regex(UPI_RE, 'Enter a valid UPI ID like name@bank').max(257)),
  panNumber: optionalUpper(z.string().regex(PAN_RE, 'Enter a valid PAN like ABCDE1234F')),
  gstNumber: optionalUpper(z.string().regex(GSTIN_RE, 'Enter a valid 15-character GSTIN')),
  notableAchievements: optional(z.string().trim().max(3000)),
  certifications: z.union([z.string().max(3000), z.array(z.string().max(200)).max(30)]).nullable().optional(),
})

// ── Document orders (P1b) ─────────────────────────────────────────────────────
/** A client placing a document order with a chosen lawyer. The price is never
 * sent — the server reads it from the lawyer's offering. */
export const documentOrderCreateSchema = z.object({
  serviceSlug: z.string().min(1).max(120),
  lawyerId: z.string().uuid(),
  payMethod: z.enum(['coins', 'razorpay']),
  customerNotes: z.string().max(2000).trim().optional(),
  // The price the client was shown, in paise. The server compares it to its own
  // current price and refuses on a mismatch; it NEVER uses this as the price.
  expectedPricePaise: z.coerce.number().int().positive().optional(),
  // A client-generated idempotency key, so a retried/slow request returns the
  // same order instead of creating or charging a second one.
  clientRequestId: z.string().uuid().optional(),
  // If this lawyer declines or does not answer, may another take the order at
  // their own price, if no higher? Only an explicit true is consent.
  open_offer_consent: z.boolean().optional().default(false),
})

export const orderDeclineSchema = z.object({
  reason: z.string().trim().min(3, 'Give a reason').max(500),
})

export const razorpayVerifySchema = z.object({
  razorpayOrderId: z.string().min(1).max(120),
  razorpayPaymentId: z.string().min(1).max(120),
  razorpaySignature: z.string().min(1).max(256),
})

export const orderRatingSchema = z.object({
  rating: z.coerce.number().int().min(1).max(5),
  comment: z.string().max(2000).trim().optional(),
})

export const orderReportProblemSchema = z.object({
  reason: z.string().min(5, 'Describe the problem').max(2000).trim(),
})

export const orderRevisionSchema = z.object({
  note: z.string({ error: 'Say what needs changing' }).trim().min(5, 'Say what needs changing').max(2000),
})

/** Files already uploaded, delivered together as one version. */
export const orderDeliverSchema = z.object({
  fileIds: z.array(z.string().uuid()).min(1, 'Add at least one file').max(MAX_DELIVERABLE_FILES, `At most ${MAX_DELIVERABLE_FILES} files at a time`)
    .refine(ids => new Set(ids).size === ids.length, 'The same file is listed twice'),
})

/** Where a cancelled order's money goes back. Optional: coins is the default. */
export const orderCancelSchema = z.object({
  refundMethod: z.enum(['coins', 'razorpay']).optional(),
})

/** After an automatic cancellation: where card money goes back to. */
export const orderRefundChoiceSchema = z.object({ refundMethod: z.enum(['coins', 'razorpay']) })

export const orderRefundSchema = z.object({
  method: z.enum(['coins', 'razorpay']).optional(),
  amountPaise: z.coerce.number().int().positive().optional(),
  reason: z.string().max(500).trim().optional(),
})

export const orderMessageSchema = z.object({
  content: z.string().max(4000).trim().optional(),
  // From POST /:id/attachment. Never a storage path: that could name any file.
  fileId: z.string().uuid().optional(),
  // Made by the app per message, so a resend after a lost reply is not a second one.
  clientMessageId: z.string().uuid().optional(),
}).refine(v => (v.content && v.content.length > 0) || v.fileId, {
  message: 'Type a message or attach a file', path: ['content'],
})

const seq = z.coerce.number().int().min(0).max(Number.MAX_SAFE_INTEGER)
export const orderMessagesQuerySchema = z.object({
  after: seq.optional(),
  before: seq.optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
}).refine(v => v.after === undefined || v.before === undefined, {
  message: 'Use after or before, not both', path: ['after'],
})
export const orderReadSchema = z.object({ seq })

export const orderCallTokenSchema = z.object({ callId: z.string().uuid().optional() })

/** A flat form: short names, plain values, and a bound on the whole. */
export const orderFilingDetailsSchema = z.object({
  data: z.record(
    z.string().min(1).max(64),
    z.union([z.string().max(2000), z.number().finite(), z.boolean(), z.null()]),
  ).refine(d => Object.keys(d).length <= 60, 'Too many fields'),
})

/** The minimum is a setting (addon_min_paise), checked by the route. The ceiling
 *  is the same sanity limit as any other charge (lib/pricing.ts). */
const turnaroundDays = z.coerce.number().int().min(1).max(60).optional()
export const orderAddonQuoteSchema = z.object({
  amountPaise: z.coerce.number().int().positive().max(MAX_ORDER_PAISE, 'That amount is too large'),
  // What the work is called, and by when. Optional only for apps from before they were asked for.
  title: z.string().trim().min(3, 'Name the extra work').max(80).optional(),
  turnaroundDays,
  note: z.string().trim().min(1, 'Say what the extra work is').max(1000),
  clientRequestId: z.string().uuid().optional(),
})
/** The database checks it again once it has been masked. */
export const orderAddonDeclineSchema = z.object({
  reason: z.string({ error: 'Say why, in at least 10 characters' }).trim().min(10, 'Say why, in at least 10 characters').max(500),
})
/** The lawyer's answer to a revision past the free ones. */
export const orderRevisionChoiceSchema = z.object({
  choice: z.enum(['free', 'quote', 'refuse']),
  amountPaise: z.coerce.number().int().positive().max(MAX_ORDER_PAISE, 'That amount is too large').optional(),
  note: z.string().trim().max(1000).optional(),
  turnaroundDays,
  clientRequestId: z.string().uuid().optional(),
}).refine(v => v.choice !== 'quote' || v.amountPaise !== undefined, { message: 'Enter a price', path: ['amountPaise'] })

export const orderAddonPaySchema = z.object({
  payMethod: z.enum(['coins', 'razorpay']),
  // What the client was shown. Compared, never charged from.
  expectedAmountPaise: z.coerce.number().int().positive(),
})

export const orderRevisionReplySchema = z.object({
  reply: z.string().trim().min(1, 'Write a reply').max(2000),
  documentCorrect: z.boolean(),
})
export const orderReviewRequestSchema = z.object({ note: z.string().max(2000).trim().optional() })

export const adminReviewDecisionSchema = z.object({
  decision: z.enum(['approve', 'free_revision', 'refund']),
  note: z.string().max(2000).trim().optional(),
  refundMethod: z.enum(['coins', 'razorpay']).optional(),
}).refine(v => v.decision !== 'free_revision' || Boolean(v.note), {
  message: 'Say what needs to be corrected', path: ['note'],
})
export const adminChatRevealSchema = z.object({ reason: z.string().trim().min(5, 'Say why you need to read it').max(500) })

// ── Lawyer document offerings (P1b) ───────────────────────────────────────────
/**
 * A lawyer enabling/pricing one of the 8 document services. Price is in paise
 * with the ₹99 floor; an enabled offering needs both a price and a turnaround
 * (also enforced by the table CHECKs and the handler). Fields are optional so a
 * partial update — e.g. just toggling enabled — leaves the rest alone.
 */
export const documentOfferingUpdateSchema = z.object({
  enabled: z.boolean(),
  pricePaise: z.coerce.number().int().min(9900, 'Price must be at least ₹99 (9900 paise)').optional().nullable(),
  turnaroundDays: z.coerce.number().int().min(1).max(60).optional().nullable(),
})

/**
 * What the browser hands back from pushManager.subscribe().
 *
 * The endpoint is the address itself — it names the push service and the device
 * together — so it is checked as a URL rather than an opaque token.
 */
export const pushSubscribeSchema = z.object({
  endpoint: z.string().url().max(1000),
  keys: z.object({
    p256dh: z.string().min(1).max(255),
    auth: z.string().min(1).max(255),
  }),
})

export const pushUnsubscribeSchema = z.object({
  endpoint: z.string().url().max(1000),
})

/**
 * One chat message. Trimmed and bounded — a consultation transcript is a legal
 * record, so an unbounded field would be a liability as well as a footgun.
 */
export const messageSendSchema = z.object({
  content: z.string().max(4000).trim().optional(),
  // A storage path, never a URL — the file lives in a private bucket and is
  // signed on read.
  attachmentUrl: z.string().max(500).optional(),
  attachmentName: z.string().max(255).optional(),
  attachmentSize: z.coerce.number().int().min(0).max(20 * 1024 * 1024).optional(),
}).refine(
  v => (v.content && v.content.length > 0) || v.attachmentUrl,
  { message: 'Type a message or attach a file' }
)

// ── Wallet ────────────────────────────────────────────────────────────────────

/**
 * A top-up, in paise. Floored at ₹50 because a smaller one costs more in
 * gateway fees than it adds, and capped so a typo cannot become ₹5,00,000.
 */
export const walletTopupOrderSchema = z.object({
  amountPaise: z.coerce.number().int().min(5000).max(5_000_00 * 100),
  /** Which advertised pack this is, so the bonus can be honoured. */
  packId: z.string().max(40).optional(),
  /** The running consultation this is for, and the total minutes to raise it to
   *  once credited. Without both, a top-up never touches a consultation. */
  extendConsultationId: z.string().uuid().optional(),
  extendToMinutes: z.number().int().min(1).max(120).optional(),
}).refine(v => (v.extendConsultationId === undefined) === (v.extendToMinutes === undefined), {
  message: 'extendConsultationId and extendToMinutes go together',
})

export const walletTopupVerifySchema = z.object({
  razorpayOrderId: z.string().min(1).max(120),
  razorpayPaymentId: z.string().min(1).max(120),
  razorpaySignature: z.string().min(1).max(256),
})

export const lawyerIdParamSchema = z.object({
  id: z.string().uuid(),
})

/**
 * What the admin needs from the lawyer. Required and reasonably long: the
 * message is sent to them verbatim, and "send more documents" helps nobody.
 */
export const adminRequestInfoSchema = z.object({
  message: z.string().min(10, 'Say what is needed — this is emailed to the lawyer').max(1000).trim(),
})

export const adminLawyerRejectBodySchema = z.object({
  reason: z.string().max(500).optional(),
})

// ── Admin portal ──────────────────────────────────────────────────────────────

/** Shared list pagination. Capped so one request cannot pull the whole table. */
export const adminListQuerySchema = z.object({
  status: z.string().max(50).optional(),
  search: z.string().max(120).trim().optional(),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(20),
})

/** Every stage of a document order (service_orders.doc_status). */
export const DOC_STATUSES = ['new', 'accepted', 'in_progress', 'awaiting_client', 'delivered', 'completed', 'cancelled', 'refunded'] as const

const adminPageSchema = adminListQuerySchema.pick({ page: true, pageSize: true })

export const adminDocumentsQuerySchema = adminPageSchema.extend({
  doc_status: z.enum(['all', ...DOC_STATUSES]).optional(),
})

export const adminTicketsQuerySchema = adminPageSchema.extend({
  status: z.enum(['all', 'open', 'in_progress', 'resolved', 'closed']).default('all'),
})

export const adminTicketReplySchema = z.object({
  message: z.string().trim().min(1, 'Write a reply').max(4000),
})

/** Why a full bank account number is being read. Spaces do not make a reason. */
export const adminBankReasonSchema = z.object({
  reason: z.string().transform(s => s.replace(/\s+/g, ' ').trim()).pipe(z.string().min(10, 'Say why you need the bank details (at least 10 characters)').max(500)),
})

export const adminAccountStatusSchema = z.object({
  status: z.enum(['suspended', 'active']),
  reason: z.string().trim().max(500).optional(),
})

export const adminAuditQuerySchema = z.object({
  entity_type: z.string().max(50).optional(),
  from: z.string().datetime({ offset: true }).or(z.string().date()).optional(),
  to: z.string().datetime({ offset: true }).or(z.string().date()).optional(),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(50),
})

export const adminSuspendBodySchema = z.object({
  reason: z.string().min(3, 'A reason is required').max(500).trim(),
})

export const adminReinstateBodySchema = z.object({
  reason: z.string().max(500).trim().optional(),
})

export const adminFlagBodySchema = z.object({
  type: z.enum(['complaint', 'warning', 'suspension', 'reinstatement']),
  reason: z.string().min(3, 'A reason is required').max(500).trim(),
})

export const adminBulkLawyerSchema = z.object({
  ids: z.array(z.string().uuid()).min(1, 'Select at least one lawyer').max(100),
  action: z.enum(['approve', 'reject']),
  reason: z.string().max(500).trim().optional(),
})

export const adminWalletAdjustSchema = z.object({
  // Rupees, two decimals. Positive only — direction comes from `type`, so a
  // negative amount on a credit can't silently invert the operation.
  amount: z.coerce.number().positive('Amount must be greater than zero').max(1_000_000),
  type: z.enum(['credit', 'debit']),
  // Where a credit goes: bonus credit, which expires in 30 days, or the client's
  // purchased balance, to put a mistake right. A debit is always from purchased.
  bucket: z.enum(['bonus', 'purchased']).default('bonus'),
  reason: z.string().min(3, 'A reason is required').max(500).trim(),
})

export const accountIdParamSchema = z.object({
  id: z.string().uuid(),
})

// ── Account deletion (admin portal) ───────────────────────────────────────────

/** One list covering every account, whatever its role. */
export const adminAccountListQuerySchema = z.object({
  role: z.enum(['all', 'client', 'lawyer', 'admin']).default('all'),
  search: z.string().max(120).trim().optional(),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(20),
})

/**
 * Deleting an account is irreversible and unwinds rows across a dozen tables,
 * so it takes more than a click: the admin retypes the account's email address
 * and states a reason, both of which are stored on the tombstone.
 */
export const adminAccountDeleteSchema = z.object({
  confirmEmail: z.string().max(255).trim().toLowerCase(),
  reason: z.string().min(5).max(500).trim(),
})

export const adminDisputeUpdateSchema = z.object({
  status: z.enum(['open', 'investigating', 'resolved', 'escalated']),
  resolutionNote: z.string().max(2000).trim().optional(),
})

export const adminPayoutGenerateSchema = z.object({
  periodStart: z.string().date(),
  periodEnd: z.string().date(),
})

export const adminPayoutHoldSchema = z.object({
  reason: z.string().min(3, 'A reason is required').max(500).trim(),
})

export const adminPayoutStatusSchema = z.object({
  status: z.enum(['pending', 'processing', 'paid', 'cancelled']),
  bankRef: z.string().max(120).trim().optional(),
})

export const adminArticleSchema = z.object({
  title: z.string().min(3).max(200).trim(),
  slug: z.string().min(3).max(200).trim().regex(/^[a-z0-9-]+$/, 'Slug must be lowercase letters, numbers and hyphens'),
  content: z.string().max(100_000),
  status: z.enum(['draft', 'published']).default('draft'),
})

export const adminArticleUpdateSchema = adminArticleSchema.partial()

export const uuidParamSchema = z.object({
  id: z.string().uuid(),
})

// ── Legal shorts ──────────────────────────────────────────────────────────────

export const shortsIngestSchema = z.object({
  // Public link to the source. Stored as the citation and, being UNIQUE,
  // doubles as the duplicate guard.
  sourceUrl: z.string().url().max(1000),
  // Optional: when omitted the backend fetches the URL. Required for PDFs and
  // captcha-gated portals, where an operator pastes the text instead.
  rawText: z.string().max(400_000).optional(),
  sourceName: z.string().max(120).trim().optional(),
})

export const shortsAutoIngestSchema = z.object({
  feeds: z.array(z.string().max(50)).max(10).optional(),
  // How many suggestions to propose. Deliberately more than will be published —
  // the editor keeps the best few. Capped because each one costs an LLM call
  // and the Groq free tier is 8,000 tokens/minute.
  limit: z.coerce.number().int().min(1).max(20).default(8),
})

export const shortsBulkSchema = z.object({
  ids: z.array(z.string().uuid()).min(1, 'Select at least one').max(50),
  action: z.enum(['approve', 'reject']),
  reason: z.string().max(500).trim().optional(),
})

/**
 * Know Your Rights review queue.
 *
 * The batch cap is higher than the shorts equivalent: this is a one-off
 * backlog of 182 imported explainers rather than a daily trickle, and an
 * editor working through a category wants to clear it in a few passes.
 */
export const knowledgeBulkSchema = z.object({
  ids: z.array(z.string().uuid()).min(1, 'Select at least one').max(200),
  action: z.enum(['approve', 'reject']),
  reason: z.string().max(500).trim().optional(),
})

export const knowledgeListQuerySchema = z.object({
  status: z.enum(['pending', 'published', 'rejected', 'all']).default('pending'),
  category: z.string().max(60).trim().optional(),
  search: z.string().max(120).trim().optional(),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(25),
})

export const shortsUpdateSchema = z.object({
  title: z.string().min(3).max(255).trim().optional(),
  summary: z.string().min(10).max(5000).trim().optional(),
  takeaway: z.string().max(2000).trim().optional(),
  category: z.string().max(100).trim().optional(),
  court: z.string().max(150).trim().optional(),
  judgmentDate: z.string().date().optional(),
  tags: z.array(z.string().max(40)).max(8).optional(),
  isPublished: z.boolean().optional(),
})

export function validateBody<T extends z.ZodType>(schema: T) {
  return (req: Request, res: Response, next: NextFunction) => {
    const result = schema.safeParse(req.body)
    if (!result.success) {
      return res.status(400).json({
        error: 'Validation failed',
        details: result.error.flatten().fieldErrors,
      })
    }
    req.body = result.data
    next()
  }
}

export function validateParams<T extends z.ZodType>(schema: T) {
  return (req: Request, res: Response, next: NextFunction) => {
    const result = schema.safeParse(req.params)
    if (!result.success) {
      return res.status(400).json({
        error: 'Validation failed',
        details: result.error.flatten().fieldErrors,
      })
    }
    req.params = result.data as Record<string, string>
    next()
  }
}

declare global {
  namespace Express {
    interface Request {
      /** Parsed + coerced query params, populated by validateQuery(). */
      validatedQuery?: unknown
    }
  }
}

export function validateQuery<T extends z.ZodType>(schema: T) {
  return (req: Request, res: Response, next: NextFunction) => {
    const result = schema.safeParse(req.query)
    if (!result.success) {
      return res.status(400).json({
        error: 'Validation failed',
        details: result.error.flatten().fieldErrors,
      })
    }
    // Express 5 exposes req.query through a getter with no setter — assigning
    // to it throws at runtime. The coerced result is attached separately so
    // handlers get real numbers/defaults instead of raw strings.
    req.validatedQuery = result.data
    next()
  }
}

/**
 * Client profile edit.
 *
 * Role, status and email are absent on purpose: they are decided elsewhere,
 * and accepting them here would turn this into a way to escalate a role. The
 * photo has its own endpoint because it is multipart.
 */
export const profileUpdateSchema = z.object({
  firstName: z.string().min(1, 'First name is required').max(50).trim().optional(),
  lastName: z.string().min(1, 'Last name is required').max(50).trim().optional(),
  phone: z
    .string()
    .trim()
    .transform(v => v.replace(/[\s-]/g, '').replace(/^\+91/, ''))
    .pipe(z.string().regex(/^[6-9]\d{9}$/, 'Enter a 10-digit Indian mobile number'))
    .optional(),
}).refine(
  v => v.firstName !== undefined || v.lastName !== undefined || v.phone !== undefined,
  { message: 'Nothing to update' },
)

/**
 * A native push token.
 *
 * Expo tokens look like ExponentPushToken[xxx] or ExpoPushToken[xxx]; the
 * shape is checked so a stray string cannot fill the table.
 */
export const deviceTokenSchema = z.object({
  token: z.string().min(10).max(255).regex(/^Exp(o|onent)PushToken\[[^\]]+\]$/, 'Not a valid push token'),
  platform: z.enum(['ios', 'android']),
  deviceName: z.string().max(120).optional(),
})

export const deviceTokenUnregisterSchema = z.object({
  token: z.string().min(10).max(255),
})

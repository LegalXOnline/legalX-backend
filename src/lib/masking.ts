/**
 * Contact-info masking for order-room chat.
 *
 * The point of the Order Room is to keep client and lawyer on-platform, so a
 * message is scrubbed of ways to take the conversation elsewhere — phone
 * numbers, emails, UPI IDs and WhatsApp/Telegram/Instagram links — before it is
 * delivered. The sender is warned, and every attempt is logged; the ORIGINAL
 * text is kept elsewhere (admin-only) — this module only produces the masked
 * form and says what it caught.
 *
 * It is deterministic (regex + a number-word dictionary), not an LLM: it runs on
 * every message and must be fast and predictable. It errs toward over-masking
 * contact-shaped text; it is a deterrent and an audit trail, not perfect NLP.
 */

export const MASK = '●●●●'

export type MaskCategory = 'email' | 'phone' | 'phone_words' | 'upi' | 'social'

export interface MaskResult {
  /** The text safe to deliver. */
  masked: string
  /** Distinct categories detected, for the sender warning and the audit log. */
  categories: MaskCategory[]
  /** Total redactions made. */
  count: number
  /** True when anything was masked. */
  hadContactInfo: boolean
}

// Number words that spell out a phone number, English and Hindi/Hinglish.
const NUMBER_WORDS = new Set([
  // English
  'zero', 'oh', 'nought', 'one', 'two', 'three', 'four', 'five', 'six', 'seven',
  'eight', 'nine', 'double', 'triple',
  // Hindi / Hinglish transliterations
  'shoonya', 'shunya', 'ek', 'do', 'teen', 'char', 'chaar', 'paanch', 'panch',
  'chhe', 'che', 'chh', 'saat', 'aath', 'ath', 'nau', 'no',
])

/** Enough consecutive number-words to be a phone number rather than prose. */
const PHONE_WORD_RUN = 7

interface Pass { category: MaskCategory; re: RegExp; unless?: (match: string) => boolean }

/** Two amounts side by side ("75000 - 90000"), not one number in two halves. */
const roundAmounts = (match: string): boolean => match.split(/\D+/).filter(Boolean).every(n => n.endsWith('00'))
/** Ten digits once a country or trunk prefix is off. */
const isMobile = (match: string): boolean => /^(?:0{0,2}91|0)?[6-9]\d{9}$/.test(match.replace(/\D/g, ''))

// Order matters: emails (which contain '@' and dots) are taken before UPI and
// social handles; explicit phone digits before number-words.
const PASSES: Pass[] = [
  // Emails, including "name (at) domain (dot) com" / "name at domain dot com".
  { category: 'email', re: /\b[a-z0-9._%+-]+\s*(?:@|\(at\)|\[at\]|\sat\s)\s*[a-z0-9.-]+\s*(?:\.|\(dot\)|\[dot\]|\sdot\s)\s*[a-z]{2,}\b/gi },
  // Messenger links.
  { category: 'social', re: /(?:https?:\/\/)?(?:www\.)?(?:wa\.me|chat\.whatsapp\.com|t\.me|telegram\.(?:me|org)|instagram\.com|instagr\.am|fb\.me|m\.me)\/[^\s]+/gi },
  // UPI IDs: handle@psp with no TLD dot (emails were already removed above).
  { category: 'upi', re: /\b[a-z0-9.\-]{2,}@[a-z]{2,}\b/gi },
  // Phone numbers: optional +91 / 0 prefix, 10–13 digits with spaces/dashes/dots.
  { category: 'phone', re: /(?<!\d)(?:(?:(?:\+|00)?91|0)[\s.\-]{0,2})?[6-9](?:(?:[\s.\-_]|\s{2}|\)[\s-]?|\s?\()?\d){9,12}(?!\d)/g },
  // The same in two or three blocks with a wider gap: "98765 - 43210", "98765/43210".
  // Blocks of three or more digits, so a date is not one.
  {
    category: 'phone', re: /(?<!\d)(?:(?:\+|00)?91[\s.,/\-–]{0,3}|0[\s.,/\-–]{0,3})?[6-9]\d{2,5}(?:[\s.,/_\-–]{1,3}\d{3,5}){1,2}(?!\d)/g,
    unless: m => !isMobile(m) || roundAmounts(m),
  },
  // A platform named with a handle after it: "insta @me", "whatsapp: me_here".
  { category: 'social', re: /\b(?:whats\s?app|telegram|insta(?:gram)?|snap(?:chat)?)\b[\s:]*@?[a-z0-9._\-]{2,}/gi },
]

/** Masks consecutive runs of spelled-out digits (≥ PHONE_WORD_RUN words). */
function maskNumberWords(text: string): { text: string; hits: number } {
  const tokens = text.split(/(\s+)/) // keep separators so we can rebuild
  let hits = 0
  let i = 0
  const out: string[] = []
  while (i < tokens.length) {
    const word = tokens[i]
    const bare = word.toLowerCase().replace(/[^a-z]/g, '')
    if (bare && NUMBER_WORDS.has(bare)) {
      // Measure the run of number-words (skipping whitespace tokens).
      let j = i
      let wordCount = 0
      while (j < tokens.length) {
        const b = tokens[j].toLowerCase().replace(/[^a-z]/g, '')
        if (tokens[j].trim() === '') { j++; continue }
        if (NUMBER_WORDS.has(b)) { wordCount++; j++ } else break
      }
      if (wordCount >= PHONE_WORD_RUN) {
        out.push(MASK)
        hits++
        i = j
        continue
      }
    }
    out.push(word)
    i++
  }
  return { text: out.join(''), hits }
}

/**
 * Digits and letters in other forms, folded to plain ones: full-width, Hindi and
 * Bengali numerals, and invisible characters dropped into the middle of a number.
 */
function fold(text: string): string {
  return text.normalize('NFKC')
    .replace(/[\u00ad\u200b-\u200f\u2060\ufeff]/g, '')
    .replace(/[\u0966-\u096f]/g, d => String(d.charCodeAt(0) - 0x0966))
    .replace(/[\u09e6-\u09ef]/g, d => String(d.charCodeAt(0) - 0x09e6))
}

/** Masks contact details. The folded text is used only when folding is what
 *  exposed one, so ordinary Hindi or Bengali numerals are delivered as typed. */
export function maskContent(input: string): MaskResult {
  const raw = typeof input === 'string' ? input : ''
  const asTyped = maskText(raw)
  const folded = fold(raw)
  if (folded === raw) return asTyped
  const asFolded = maskText(folded)
  return asFolded.count > asTyped.count ? asFolded : asTyped
}

/** A file name safe to show the other side: contact details in it are not worth
 *  half-hiding, so the name is replaced. */
export function maskFileName(name: string, fallback: string): string {
  const clean = name.replace(/[\u0000-\u001f\u007f/\\]/g, '').trim().slice(0, 255)
  if (!clean) return fallback
  return maskContent(clean).hadContactInfo || maskContent(clean.replace(/[_-]+/g, ' ')).hadContactInfo ? fallback : clean
}

function maskText(input: string): MaskResult {
  let text = input
  const categories = new Set<MaskCategory>()
  let count = 0

  for (const { category, re, unless } of PASSES) {
    text = text.replace(re, match => { if (unless?.(match)) return match; count++; categories.add(category); return MASK })
  }

  const words = maskNumberWords(text)
  if (words.hits > 0) {
    text = words.text
    count += words.hits
    categories.add('phone_words')
  }

  return {
    masked: text,
    categories: [...categories],
    count,
    hadContactInfo: count > 0,
  }
}

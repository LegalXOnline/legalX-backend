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

interface Pass { category: MaskCategory; re: RegExp }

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
  { category: 'phone', re: /(?<![\w])(?:(?:\+|00)?91[\s.\-]?)?[6-9](?:[\s.\-]?\d){9,12}(?![\w])/g },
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

export function maskContent(input: string): MaskResult {
  let text = typeof input === 'string' ? input : ''
  const categories = new Set<MaskCategory>()
  let count = 0

  for (const { category, re } of PASSES) {
    text = text.replace(re, () => { count++; categories.add(category); return MASK })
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

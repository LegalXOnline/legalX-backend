import { createClient } from '@supabase/supabase-js'

// Separate storage client (never user-JWT-scoped), as in routes/upload.ts.
export const storageClient = createClient(process.env.SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!, {
  auth: { persistSession: false, autoRefreshToken: false },
})
export const DELIVERABLE_BUCKET = 'legalx-lawyer-docs'
const LINK_SECONDS = 3600
/** The finished document. Screens ask for a new link when one is opened. */
export const DELIVERABLE_LINK_SECONDS = 600

/** Hour-long (by default) links for private files, in one request. A file that cannot be
 *  signed is simply absent. */
export async function signFiles(paths: (string | null)[], seconds = LINK_SECONDS): Promise<Map<string, string>> {
  const wanted = [...new Set(paths.filter((p): p is string => Boolean(p)))]
  if (wanted.length === 0) return new Map()
  const { data } = await storageClient.storage.from(DELIVERABLE_BUCKET).createSignedUrls(wanted, seconds)
  return new Map((data ?? []).flatMap(d => d.path && d.signedUrl ? [[d.path, d.signedUrl] as [string, string]] : []))
}

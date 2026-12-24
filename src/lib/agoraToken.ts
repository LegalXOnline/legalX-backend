import crypto from 'crypto'
import { RtcTokenBuilder, RtcRole } from 'agora-token'

/** Agora honours a token for at most 24 hours. */
const MAX_TTL_SECONDS = 86_400

// ── Agora token helpers ───────────────────────────────────────────────────────
// Channel = consultationId (unique per session)
// uid = numeric hash of userId string (Agora requires uint32)
export function userIdToUid(userId: string): number {
  // Deterministic numeric UID from UUID string.
  //
  // Agora documents the uid as a uint32, but the Android and iOS SDKs take it
  // as a signed 32-bit int. Anything above 2^31-1 arrives negative, stops
  // matching the uid the token was signed for, and the join then fails with no
  // error on either side — the caller sits on "Connecting..." while the other
  // end waits for somebody who never appears. Just over half of all accounts
  // hashed into that range, so it looked intermittent rather than broken.
  //
  // 0 is excluded because Agora reads it as "assign me any uid", which would
  // hand out one the token does not cover.
  const hash = crypto.createHash('md5').update(userId).digest()
  return (hash.readUInt32BE(0) % 2_147_483_646) + 1
}

/**
 * Both parties are issued a PUBLISHER token.
 *
 * A consultation is two-way: the client speaks as much as the lawyer, so a
 * SUBSCRIBER token — which cannot publish audio or video — is wrong for either
 * of them. It happens to work today only because the room joins with
 * `mode: 'rtc'`, where Agora ignores the role; switching the client to
 * `mode: 'live'` for any reason would silently mute every client with no error
 * to trace. The `role` argument is kept because the caller uses it to say who
 * is who, and it still decides nothing else.
 */
export function generateAgoraToken(
  channelName: string,
  userId: string,
  _role: 'client' | 'host',
  ttlSeconds: number,
): string {
  const appId = process.env.AGORA_APP_ID!
  const appCertificate = process.env.AGORA_APP_CERTIFICATE!
  const uid = userIdToUid(userId)
  const agoraRole = RtcRole.PUBLISHER

  // Seconds from now, NOT a clock timestamp. The library adds the issue time
  // itself; handing it Date.now()/1000 + ttl minted tokens good for decades, so
  // no limit computed anywhere else was ever enforced. The guard refuses the
  // same mistake if it is made again.
  const expire = Math.floor(ttlSeconds)
  if (!Number.isFinite(expire) || expire < 1 || expire > MAX_TTL_SECONDS) {
    throw new Error('Agora token TTL must be seconds from now, at most a day')
  }

  return RtcTokenBuilder.buildTokenWithUid(
    appId,
    appCertificate,
    channelName,
    uid,
    agoraRole,
    expire,
    expire,
  )
}

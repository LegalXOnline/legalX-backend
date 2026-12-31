/**
 * The oldest build of each app that still works with this server. An app older than
 * its minimum shows a full-screen "Please update" and nothing else.
 *
 * Set here with the release that needs it. An environment variable overrides one
 * without a deploy (say, to force out a bad build): MIN_APP_VERSION_ANDROID,
 * MIN_APP_VERSION_IOS and CURRENT_APP_VERSION, each with a LAWYER_ prefix for the
 * lawyer app. APP_FORCE_UPDATE=false switches the whole thing off.
 */
export type AppName = 'client' | 'lawyer'

/** 1.1.0 is the first with wallet buckets, add-on slots and further revisions. */
const BASELINE = '1.1.0'
const VERSION = /^\d+\.\d+\.\d+$/

export function appVersion(app: AppName, env: Record<string, string | undefined> = process.env) {
  const prefix = app === 'lawyer' ? 'LAWYER_' : ''
  // A mistyped value must not lock everyone out.
  const read = (name: string) => { const v = env[prefix + name]?.trim() ?? ''; return VERSION.test(v) ? v : BASELINE }
  return {
    minSupportedAndroid: read('MIN_APP_VERSION_ANDROID'),
    minSupportedIOS: read('MIN_APP_VERSION_IOS'),
    currentVersion: read('CURRENT_APP_VERSION'),
    forceUpdate: env.APP_FORCE_UPDATE !== 'false',
  }
}

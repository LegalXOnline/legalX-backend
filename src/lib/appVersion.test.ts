import { test } from 'node:test'
import assert from 'node:assert/strict'
import { appVersion } from './appVersion'

test('defaults, an override for one app only, and a typo that locks nobody out', () => {
  const base = { minSupportedAndroid: '1.1.0', minSupportedIOS: '1.1.0', currentVersion: '1.1.0', forceUpdate: true }
  assert.deepEqual(appVersion('client', {}), base)
  const env = { LAWYER_MIN_APP_VERSION_ANDROID: '1.2.0', MIN_APP_VERSION_IOS: 'v9', APP_FORCE_UPDATE: 'false' }
  assert.deepEqual(appVersion('client', env), { ...base, forceUpdate: false })
  assert.deepEqual(appVersion('lawyer', env), { ...base, minSupportedAndroid: '1.2.0', forceUpdate: false })
})

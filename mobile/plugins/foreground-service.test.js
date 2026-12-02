const assert = require('node:assert/strict')
const { test } = require('node:test')
const { join } = require('node:path')
const { AndroidConfig } = require('expo/config-plugins')
const { configureManifest, configureActivity, configureApplication } = require('./android-foreground-service.js')
const { expo } = require('../app.json')

test('prebuild registers the private dataSync service and adds the required Android permissions once', async () => {
  assert.ok(expo.plugins.includes('./plugins/android-foreground-service.js'))
  const manifest = await AndroidConfig.Manifest.readAndroidManifestAsync(join(__dirname, 'fixtures', 'expo-58-android-manifest.xml'))
  const configured = configureManifest(manifest)
  const once = structuredClone(configured)
  assert.deepEqual(configureManifest(configured), once)
  const permissions = AndroidConfig.Permissions.getPermissions(configured)
  assert.deepEqual(permissions.sort(), [
    'android.permission.FOREGROUND_SERVICE', 'android.permission.FOREGROUND_SERVICE_DATA_SYNC',
    'android.permission.INTERNET', 'android.permission.POST_NOTIFICATIONS',
  ])
  const app = AndroidConfig.Manifest.getMainApplicationOrThrow(configured)
  assert.deepEqual(app.service.map(service => service.$), [
    { 'android:name': '.UnrelatedService', 'android:exported': 'false' },
    { 'android:name': '.PhoneLinkService', 'android:exported': 'false', 'android:foregroundServiceType': 'dataSync', 'android:stopWithTask': 'false' },
  ])
})

test('the Activity and React package hooks are idempotent and fail on a different template layout', () => {
  const activity = configureActivity('class MainActivity : ReactActivity() {\n}')
  assert.match(activity, /override fun onPause\(\) \{\s+PhoneLinkService.onBackground\(this\)\s+super.onPause\(\)/)
  assert.match(activity, /override fun onResume\(\) \{\s+super.onResume\(\)\s+PhoneLinkService.onForeground\(this\)/)
  assert.equal(configureActivity(activity), activity)
  const application = configureApplication('PackageList(this).packages.apply {\n}')
  assert.match(application, /add\(PhoneLinkPackage\(\)\)/)
  assert.equal(configureApplication(application), application)
  assert.throws(() => configureActivity('class MainActivity {}'), /unexpected Kotlin source/)
  assert.throws(() => configureApplication('class MainApplication {}'), /unexpected Kotlin source/)
})

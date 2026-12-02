const { readFileSync, writeFileSync } = require('node:fs')
const { dirname, join } = require('node:path')
const {
  AndroidConfig, withAndroidManifest, withMainActivity, withMainApplication,
} = require('expo/config-plugins')

const PERMISSIONS = ['FOREGROUND_SERVICE', 'FOREGROUND_SERVICE_DATA_SYNC', 'POST_NOTIFICATIONS']
const SERVICE = '.PhoneLinkService'

function configureManifest(manifest) {
  AndroidConfig.Permissions.ensurePermissions(manifest, PERMISSIONS)
  const app = AndroidConfig.Manifest.getMainApplicationOrThrow(manifest)
  const services = app.service ??= []
  const attributes = { 'android:name': SERVICE, 'android:exported': 'false', 'android:foregroundServiceType': 'dataSync', 'android:stopWithTask': 'false' }
  const existing = services.find(service => service.$['android:name'] === SERVICE)
  if (existing) Object.assign(existing.$, attributes)
  else services.push({ $: attributes })
  return manifest
}

function insert(source, anchor, addition) {
  if (source.includes(addition)) return source
  if (!source.includes(anchor)) throw new Error('android-foreground-service: unexpected Kotlin source')
  return source.replace(anchor, anchor + addition)
}

function configureActivity(source) {
  return insert(source, 'class MainActivity : ReactActivity() {', `
  override fun onPause() {
    PhoneLinkService.onBackground(this)
    super.onPause()
  }

  override fun onResume() {
    super.onResume()
    PhoneLinkService.onForeground(this)
  }
`)
}

function configureApplication(source) {
  return insert(source, 'PackageList(this).packages.apply {', '\n          add(PhoneLinkPackage())')
}

module.exports = config => withMainActivity(withMainApplication(withAndroidManifest(config, mod => {
  configureManifest(mod.modResults)
  return mod
}), mod => {
  mod.modResults.contents = configureApplication(mod.modResults.contents)
  const packageName = mod.android?.package
  if (!packageName) throw new Error('android-foreground-service: missing Android package')
  const template = readFileSync(join(__dirname, 'android', 'PhoneLinkService.kt'), 'utf8')
  writeFileSync(join(dirname(mod.modResults.path), 'PhoneLinkService.kt'), template.replace('__PACKAGE__', packageName))
  return mod
}), mod => {
  mod.modResults.contents = configureActivity(mod.modResults.contents)
  return mod
})
module.exports.configureManifest = configureManifest
module.exports.configureActivity = configureActivity
module.exports.configureApplication = configureApplication

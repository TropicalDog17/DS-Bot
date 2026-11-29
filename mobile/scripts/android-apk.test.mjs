import assert from 'node:assert/strict'
import test from 'node:test'
import { checkApk } from './android-apk.mjs'

const release = {
  entries: 'AndroidManifest.xml\nassets/index.android.bundle\nlib/arm64-v8a/libreactnative.so\n',
  badging: "package: name='io.github.fei2411.dsbot' versionCode='300899' versionName='0.3.8'\nnative-code: 'arm64-v8a'\n",
  signing: { status: 0 },
  alignment: { status: 0 },
}

test('accepts a signed, aligned arm64 release APK', () => {
  assert.deepEqual(checkApk(release), { versionName: '0.3.8', abi: 'arm64-v8a' })
})

test('accepts an x86_64 release APK when that ABI is requested', () => {
  const x86 = {
    ...release,
    entries: 'AndroidManifest.xml\nassets/index.android.bundle\nlib/x86_64/libreactnative.so\n',
    abi: 'x86_64',
  }
  assert.deepEqual(checkApk(x86), { versionName: '0.3.8', abi: 'x86_64' })
})

test('rejects an arm64 APK when x86_64 is requested', () => {
  assert.throws(() => checkApk({ ...release, abi: 'x86_64' }), /unexpected files under lib/)
})

test('rejects an ABI the script cannot build', () => {
  assert.throws(() => checkApk({ ...release, abi: 'armeabi-v7a' }), /unsupported ABI armeabi-v7a/)
})

test('rejects an APK without the React Native bundle', () => {
  const entries = release.entries.replace('assets/index.android.bundle\n', '')
  assert.throws(() => checkApk({ ...release, entries }), /missing assets\/index\.android\.bundle/)
})

for (const abi of ['x86', 'x86_64', 'armeabi-v7a']) {
  test(`rejects an APK containing ${abi} libraries alongside arm64`, () => {
    const entries = release.entries + `lib/${abi}/libreactnative.so\n`
    assert.throws(() => checkApk({ ...release, entries }), /unexpected files under lib/)
  })
}

test('rejects an APK without arm64 libraries', () => {
  const entries = release.entries.replace('lib/arm64-v8a/libreactnative.so\n', 'lib/arm64-v8a/\n')
  assert.throws(() => checkApk({ ...release, entries }), /missing native libraries/)
})

test('rejects a debuggable APK', () => {
  const badging = release.badging + 'application-debuggable\n'
  assert.throws(() => checkApk({ ...release, badging }), /APK is debuggable/)
})

test('rejects an APK that fails signature verification', () => {
  const signing = { status: 1, stderr: 'DOES NOT VERIFY' }
  assert.throws(() => checkApk({ ...release, signing }), /apksigner verify failed\nDOES NOT VERIFY/)
})

test('rejects an APK that fails alignment verification', () => {
  const alignment = { status: 1 }
  assert.throws(() => checkApk({ ...release, alignment }), /zipalign -c failed/)
})

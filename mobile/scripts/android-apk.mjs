import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createReadStream, readdirSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const abis = ['arm64-v8a', 'x86_64']

export function checkApk({ entries, badging, signing, alignment, abi = abis[0] }) {
  if (!abis.includes(abi)) {
    throw new Error(`unsupported ABI ${abi}, expected one of ${abis.join(', ')}`)
  }
  const files = entries.split(/\r?\n/)
  if (!files.includes('assets/index.android.bundle')) {
    throw new Error('missing assets/index.android.bundle')
  }
  const libraries = files.filter(name => name.startsWith('lib/') && name !== 'lib/')
  if (libraries.some(name => !name.startsWith(`lib/${abi}/`))) {
    throw new Error(`unexpected files under lib/, expected only lib/${abi}/`)
  }
  if (!libraries.some(name => name.endsWith('.so'))) {
    throw new Error(`missing native libraries under lib/${abi}/`)
  }
  if (/^application-debuggable\b/m.test(badging)) {
    throw new Error('APK is debuggable')
  }
  const versionName = /^package: .* versionName='([^']+)'/m.exec(badging)?.[1]
  if (!versionName) {
    throw new Error('aapt2 did not report a versionName')
  }
  assertCommand(signing, 'apksigner verify')
  assertCommand(alignment, 'zipalign -c')
  return { versionName, abi }
}

function assertCommand(result, name) {
  if (result.status !== 0) {
    const details = result.error?.message || result.stderr?.trim() || result.stdout?.trim()
    throw new Error(`${name} failed${details ? `\n${details}` : ''}`)
  }
}

function androidBuildTools() {
  const sdk = process.env.ANDROID_HOME || process.env.ANDROID_SDK_ROOT
  if (!sdk) {
    throw new Error('set ANDROID_HOME to the Android SDK directory')
  }
  const root = resolve(sdk, 'build-tools')
  const versions = readdirSync(root, { withFileTypes: true })
    .filter(entry => (entry.isDirectory() || entry.isSymbolicLink()) && /^\d+(\.\d+)+$/.test(entry.name))
    .map(entry => entry.name)
    .sort((a, b) => b.localeCompare(a, 'en', { numeric: true }))
  if (!versions.length) {
    throw new Error(`install Android SDK Build Tools in ${root}`)
  }
  return join(root, versions[0])
}

async function inspectApk(apk) {
  const size = statSync(apk).size
  const abi = process.env.DSBOT_ANDROID_ABI || abis[0]
  const tools = androidBuildTools()
  const run = (command, args) => spawnSync(command, [...args, apk], { encoding: 'utf8' })
  const listing = run('unzip', ['-Z1'])
  assertCommand(listing, 'unzip -Z1')
  const badging = run(join(tools, 'aapt2'), ['dump', 'badging'])
  assertCommand(badging, 'aapt2 dump badging')
  const { versionName, abi: checkedAbi } = checkApk({
    entries: listing.stdout,
    badging: badging.stdout,
    signing: run(join(tools, 'apksigner'), ['verify']),
    alignment: run(join(tools, 'zipalign'), ['-c', '-P', '16', '4']),
    abi,
  })
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(apk)) {
    hash.update(chunk)
  }
  console.log(`Size: ${size} bytes\nSHA-256: ${hash.digest('hex')}\nversionName: ${versionName}\nABI: ${checkedAbi}`)
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    await inspectApk(resolve(process.argv[2]))
  } catch (error) {
    console.error(`android-apk: ${error.message}`)
    process.exitCode = 1
  }
}

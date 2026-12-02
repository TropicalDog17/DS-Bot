#!/usr/bin/env node
// Measures how often tool calls are refused for invalid arguments, from the Session
// logs of a DSH_HOME, and replays each refused call through the argument normalizer
// against the tool schema the model was shown. The report holds counts, tool names and
// models only: recorded arguments can carry secrets, so none of them is written out.
import { execFileSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { validateJsonSchemaValue } from '@deepseek-ai/dsh-tools'

function parseArgs(argv) {
  const args = { _: [] }
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i]
    if (!token.startsWith('--')) {
      args._.push(token)
      continue
    }
    const next = argv[i + 1]
    if (next !== undefined && !next.startsWith('--')) {
      args[token.slice(2)] = next
      i += 1
    } else {
      args[token.slice(2)] = true
    }
  }
  return args
}

function usageHelp() {
  console.log([
    'Usage (from ds-bot/):',
    '  node --import ./test/harness-resolve.mjs dev/arg-forms-benchmark.mjs snapshot --home <DSH_HOME> [--since <ISO>] [--until <ISO>] [--label <text>] [--out <file.json>]',
    '  node --import ./test/harness-resolve.mjs dev/arg-forms-benchmark.mjs diff <before.json> <after.json>',
  ].join('\n'))
}

function sessionLogs(home) {
  const root = join(home, 'sessions')
  const found = []
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name)
      if (entry.isDirectory()) walk(path)
      else if (/^session\.v\d+\.jsonl(\.zstd)?$/.test(entry.name)) found.push(path)
    }
  }
  if (existsSync(root)) walk(root)
  return found.sort()
}

function readEvents(path) {
  // Session logs are appended zstd frames; Node's zlib reads only the first frame.
  const text = path.endsWith('.zstd')
    ? execFileSync('zstd', ['-dcq', path], { encoding: 'utf8', maxBuffer: 1 << 30 })
    : readFileSync(path, 'utf8')
  const events = []
  for (const line of text.split('\n')) {
    if (line === '') continue
    try {
      events.push(JSON.parse(line))
    } catch {
      // A Session still being written can end in a partial line.
    }
  }
  return events
}

const bump = (map, key, field, by = 1) => {
  map[key] ??= { calls: 0, rejections: 0 }
  map[key][field] += by
}

function violationsOf(text) {
  const message = /invalid arguments: (.*)$/s.exec(text ?? '')?.[1] ?? ''
  return message.split('; ').map(part => part.replace(/\s+/g, ' ').slice(0, 120)).filter(Boolean)
}

async function loadNormalizer() {
  try {
    const module = await import('../src/host/arg-forms.ts')
    return module.normalArgs
  } catch (error) {
    if (error?.code === 'ERR_MODULE_NOT_FOUND') return undefined
    throw error
  }
}

const isValid = (schema, args) => validateJsonSchemaValue(schema, args, '').length === 0

function emptyTrial(normalizer) {
  return {
    normalizer: normalizer === undefined ? 'none' : 'normalArgs',
    rejectedSamples: 0,
    noSchema: 0,
    unparsable: 0,
    wins: 0,
    stillRejected: 0,
    acceptedSamples: 0,
    lenientAlready: 0,
    identityCost: 0,
    idempotenceCost: 0,
    rules: {},
    winsByTool: {},
  }
}

function replay(trial, normalizer, schema, args, rejected, tool) {
  if (normalizer === undefined) return
  const first = normalizer(schema, args)
  if (!rejected) {
    // DS Bot's own tools already read such spellings leniently, so a call can succeed
    // without its arguments passing the schema as written.
    if (!isValid(schema, args)) {
      trial.lenientAlready += 1
      return
    }
    trial.acceptedSamples += 1
    if (first.args !== args || first.rules.length > 0) trial.identityCost += 1
    return
  }
  if (first.rules.length > 0 && normalizer(schema, first.args).rules.length > 0) trial.idempotenceCost += 1
  if (first.rules.length > 0 && isValid(schema, first.args)) {
    trial.wins += 1
    trial.winsByTool[tool] = (trial.winsByTool[tool] ?? 0) + 1
    for (const rule of first.rules) trial.rules[rule] = (trial.rules[rule] ?? 0) + 1
  } else {
    trial.stillRejected += 1
  }
}

async function snapshot(args) {
  const home = args.home
  if (typeof home !== 'string') throw new Error('--home <DSH_HOME> is required')
  const since = args.since ? Date.parse(args.since) : -Infinity
  const until = args.until ? Date.parse(args.until) : Infinity
  const normalizer = await loadNormalizer()
  const report = {
    version: 1,
    label: typeof args.label === 'string' ? args.label : undefined,
    takenAt: new Date().toISOString(),
    window: { since: args.since ?? null, until: args.until ?? null },
    sessions: 0,
    calls: 0,
    rejections: 0,
    rejectionsPer1k: 0,
    firstCallAt: null,
    lastCallAt: null,
    byTool: {},
    byModel: {},
    violations: {},
    trial: emptyTrial(normalizer),
  }
  let first = Infinity
  let last = -Infinity
  for (const path of sessionLogs(home)) {
    if (statSync(path).mtimeMs < since) continue
    let model = 'unknown'
    let schemas = new Map()
    const pending = new Map()
    let counted = false
    for (const event of readEvents(path)) {
      const data = event.data ?? {}
      if (event.type === 'model/selection') model = `${data.provider}/${data.model}`
      else if (event.type === 'request/header') {
        const config = data.header?.config
        if (config?.model) model = `${config.provider}/${config.model}`
        schemas = new Map((data.header?.tools ?? []).map(tool => [tool.name, tool.parameters]))
      } else if (event.type === 'tool/call') {
        if (event.time < since || event.time > until) continue
        pending.set(data.callId, { name: data.name, arguments: data.arguments, model, schema: schemas.get(data.name), time: event.time })
      } else if (event.type === 'tool/result') {
        const callId = data.message?.toolCallId ?? data.message?.source?.callId
        const call = pending.get(callId)
        if (call === undefined) continue
        pending.delete(callId)
        if (!counted) {
          report.sessions += 1
          counted = true
        }
        first = Math.min(first, call.time)
        last = Math.max(last, call.time)
        const rejected = data.error?.code === 'INVALID_ARGS'
        report.calls += 1
        bump(report.byTool, call.name, 'calls')
        bump(report.byModel, call.model, 'calls')
        if (rejected) {
          report.rejections += 1
          bump(report.byTool, call.name, 'rejections')
          bump(report.byModel, call.model, 'rejections')
          const text = data.message?.content?.find?.(part => part.type === 'text')?.text
          for (const violation of violationsOf(text)) report.violations[violation] = (report.violations[violation] ?? 0) + 1
          report.trial.rejectedSamples += 1
        }
        if (call.schema === undefined) {
          if (rejected) report.trial.noSchema += 1
          continue
        }
        let parsed
        try {
          parsed = typeof call.arguments === 'string' ? JSON.parse(call.arguments) : call.arguments
        } catch {
          if (rejected) report.trial.unparsable += 1
          continue
        }
        replay(report.trial, normalizer, call.schema, parsed, rejected, call.name)
      }
    }
  }
  report.rejectionsPer1k = report.calls === 0 ? 0 : Math.round((report.rejections / report.calls) * 1e6) / 1e3
  report.firstCallAt = Number.isFinite(first) ? new Date(first).toISOString() : null
  report.lastCallAt = Number.isFinite(last) ? new Date(last).toISOString() : null
  const left = report.rejections - report.trial.wins
  report.trial.projectedRejectionsPer1k = report.calls === 0 ? 0 : Math.round((left / report.calls) * 1e6) / 1e3
  for (const key of ['byTool', 'byModel', 'violations']) {
    const sorted = Object.entries(report[key]).sort(([, a], [, b]) => (b.rejections ?? b) - (a.rejections ?? a) || (b.calls ?? 0) - (a.calls ?? 0))
    report[key] = Object.fromEntries(key === 'byTool' ? sorted.filter(([, row]) => row.rejections > 0) : sorted)
  }
  return report
}

function printSummary(report) {
  const t = report.trial
  console.log(`${report.label ?? 'snapshot'}: ${report.sessions} Sessions, ${report.calls} tool calls, ${report.rejections} refused for invalid arguments (${report.rejectionsPer1k} per 1k)`)
  console.log(`  window ${report.firstCallAt} .. ${report.lastCallAt}`)
  for (const [model, row] of Object.entries(report.byModel)) if (row.rejections > 0) console.log(`  model ${model}: ${row.rejections}/${row.calls}`)
  for (const [tool, row] of Object.entries(report.byTool).slice(0, 10)) console.log(`  tool ${tool}: ${row.rejections}/${row.calls}`)
  for (const [violation, count] of Object.entries(report.violations).slice(0, 10)) console.log(`  ${count}x ${violation}`)
  if (t.normalizer === 'none') console.log('  trial: no normalizer in this checkout')
  else console.log(`  trial: ${t.wins}/${t.rejectedSamples} refused calls would pass (projected ${t.projectedRejectionsPer1k} per 1k); identity cost ${t.identityCost}/${t.acceptedSamples} (${t.lenientAlready} already read leniently), idempotence cost ${t.idempotenceCost}, no schema ${t.noSchema}, rules ${JSON.stringify(t.rules)}`)
}

function diff(beforePath, afterPath) {
  const before = JSON.parse(readFileSync(beforePath, 'utf8'))
  const after = JSON.parse(readFileSync(afterPath, 'utf8'))
  const line = (name, a, b) => console.log(`${name.padEnd(28)} ${String(a).padStart(10)} -> ${String(b).padStart(10)}`)
  line('tool calls', before.calls, after.calls)
  line('refused (invalid arguments)', before.rejections, after.rejections)
  line('refused per 1k', before.rejectionsPer1k, after.rejectionsPer1k)
  line('trial projected per 1k', before.trial?.projectedRejectionsPer1k ?? '-', after.trial?.projectedRejectionsPer1k ?? '-')
}

const args = parseArgs(process.argv.slice(2))
const [command, ...rest] = args._
if (command === 'snapshot') {
  const report = await snapshot(args)
  if (typeof args.out === 'string') writeFileSync(args.out, `${JSON.stringify(report, null, 2)}\n`)
  printSummary(report)
} else if (command === 'diff' && rest.length === 2) {
  diff(rest[0], rest[1])
} else {
  usageHelp()
  process.exitCode = 1
}

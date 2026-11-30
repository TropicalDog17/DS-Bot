import test from 'node:test'
import assert from 'node:assert/strict'
import { install, normalArgs } from '../src/host/arg-forms.ts'

const BASH = {
  type: 'object',
  properties: {
    command: { type: 'string' },
    timeoutMs: { type: 'number' },
    run_in_background: { type: 'boolean' },
  },
  required: ['command'],
  additionalProperties: false,
}

const WAIT = {
  type: 'object',
  properties: {
    pane: { type: 'string' },
    until: { type: 'array', items: { type: 'string', enum: ['idle', 'done', 'blocked'] } },
    mode: { type: 'string', enum: ['quick', 'thorough'] },
    note: { type: 'string' },
  },
  required: ['pane'],
  additionalProperties: false,
}

test('arguments the schema accepts come back as the same object', () => {
  const args = { command: 'ls', timeoutMs: 1000 }
  const result = normalArgs(BASH, args)
  assert.equal(result.args, args)
  assert.deepEqual(result.rules, [])
})

test('a number or a boolean written as a string reads as the value it spells', () => {
  const args = { command: 'ls', timeoutMs: '300000', run_in_background: 'true' }
  const result = normalArgs(BASH, args)
  assert.deepEqual(result.args, { command: 'ls', timeoutMs: 300000, run_in_background: true })
  assert.deepEqual(result.rules, ['numeric-string', 'boolean-string'])
  assert.equal(args.timeoutMs, '300000')
})

test('an array written as a JSON string reads as the array, in its normal form', () => {
  const result = normalArgs(WAIT, { pane: 'p1', until: '["Idle", "done"]' })
  assert.deepEqual(result.args, { pane: 'p1', until: ['idle', 'done'] })
  assert.deepEqual(result.rules, ['json-string', 'enum-form'])
})

test('an enum member and a key in another spelling read as the declared ones', () => {
  assert.deepEqual(normalArgs(WAIT, { pane: 'p1', mode: 'Thorough' }).args, { pane: 'p1', mode: 'thorough' })
  assert.deepEqual(normalArgs(BASH, { command: 'ls', timeout_ms: 5 }).args, { command: 'ls', timeoutMs: 5 })
  assert.deepEqual(normalArgs(BASH, { command: 'ls', 'Run-In-Background': false }).args, { command: 'ls', run_in_background: false })
})

test('null for an optional field that takes no null leaves the field out', () => {
  const result = normalArgs(WAIT, { pane: 'p1', note: null })
  assert.deepEqual(result.args, { pane: 'p1' })
  assert.deepEqual(result.rules, ['optional-null'])
  assert.equal(normalArgs(WAIT, { pane: null }).args.pane, null)
})

test('a call that is still wrong after the rewrite comes back unchanged for DSH to refuse', () => {
  const args = { command: 'ls', timeoutMs: '300000', run_in_background: 'maybe' }
  const result = normalArgs(BASH, args)
  assert.equal(result.args, args)
  assert.deepEqual(result.rules, [])
  const missing = { timeoutMs: '5' }
  assert.equal(normalArgs(BASH, missing).args, missing)
})

test('no rewrite guesses between two declared names or values', () => {
  const twins = {
    type: 'object',
    properties: { run_mode: { type: 'string' }, 'run-mode': { type: 'string' }, level: { type: 'string', enum: ['Low', 'low_'] } },
    additionalProperties: false,
  }
  const key = { RunMode: 'x' }
  assert.equal(normalArgs(twins, key).args, key)
  const value = { level: 'LOW' }
  assert.equal(normalArgs(twins, value).args, value)
  const taken = { command: 'ls', timeoutMs: 1, timeout_ms: 2 }
  assert.equal(normalArgs(BASH, taken).args, taken)
})

test('a key in another spelling is not renamed where the schema takes other keys', () => {
  const open = { ...BASH, additionalProperties: true }
  const args = { command: 'ls', timeout_ms: '5' }
  assert.equal(normalArgs(open, args).args, args)
})

test('normal arguments stay normal on a second pass', () => {
  const first = normalArgs(WAIT, { pane: 'p1', until: '["IDLE"]', note: null })
  const second = normalArgs(WAIT, first.args)
  assert.equal(second.args, first.args)
  assert.deepEqual(second.rules, [])
})

test('every tool call runs with its arguments in normal form', async () => {
  let handler
  const logged = []
  const ctx = {
    on: (name, fn) => {
      assert.equal(name, 'tools/execute')
      handler = fn
    },
    tools: { get: name => (name === 'bash' ? { parameters: BASH } : undefined) },
    logger: { info: (...line) => logged.push(line) },
  }
  install({ ctx })
  const exec = { name: 'bash', arguments: { command: 'ls', timeoutMs: '300000' } }
  const result = await handler(exec, async () => exec.arguments)
  assert.deepEqual(result, { command: 'ls', timeoutMs: 300000 })
  assert.equal(logged.length, 1)
  const unknown = { name: 'other', arguments: { a: '1' } }
  assert.equal(await handler(unknown, async () => unknown.arguments), unknown.arguments)
})

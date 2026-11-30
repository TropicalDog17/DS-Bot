// Models write some arguments in a form the tool schema does not take — a number or a
// boolean as a string ("timeoutMs": "300000"), an array as a JSON string, an enum in
// another case, a key in another spelling, null for an optional field — and DSH's strict
// check then refuses the whole call. Before any tool runs, the arguments are rewritten
// into the declared form when that is a pure change of spelling; the rewrite is used
// only when the rewritten arguments pass the schema, so a call that is wrong in substance
// still reaches DSH's check unchanged and gets its normal error.
import { validateJsonSchemaValue } from '@deepseek-ai/dsh-tools'

export type ArgRule = 'boolean-string' | 'numeric-string' | 'json-string' | 'enum-form' | 'key-form' | 'optional-null'

const NUMERIC = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i
const isRecord = (value): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value)
const typesOf = schema => (Array.isArray(schema.type) ? schema.type : [schema.type])
const spelling = (text: string) => (/^[a-z][a-z0-9 _-]*$/i.test(text) ? text.toLowerCase().replace(/[ _-]/g, '') : undefined)

function accepts(schema, value) {
  try {
    return validateJsonSchemaValue(schema, value, '').length === 0
  } catch {
    return false
  }
}

function onlySameSpelling(names: string[], text: string) {
  const wanted = spelling(text)
  if (wanted === undefined) return undefined
  const matches = names.filter(name => spelling(name) === wanted)
  return matches.length === 1 ? matches[0] : undefined
}

function fromString(schema, text: string, rules: ArgRule[]) {
  const types = typesOf(schema)
  if (Array.isArray(schema.enum) && !schema.enum.includes(text)) {
    const member = onlySameSpelling(schema.enum.filter(value => typeof value === 'string'), text)
    if (member !== undefined) {
      rules.push('enum-form')
      return member
    }
  }
  if (types.includes('string')) return text
  const trimmed = text.trim()
  const lower = trimmed.toLowerCase()
  if (types.includes('boolean') && (lower === 'true' || lower === 'false')) {
    rules.push('boolean-string')
    return lower === 'true'
  }
  if ((types.includes('number') || types.includes('integer')) && NUMERIC.test(trimmed)) {
    const number = Number(trimmed)
    if (Number.isFinite(number) && (types.includes('number') || Number.isInteger(number))) {
      rules.push('numeric-string')
      return number
    }
  }
  if ((types.includes('array') && trimmed.startsWith('[')) || (types.includes('object') && trimmed.startsWith('{'))) {
    let parsed
    try {
      parsed = JSON.parse(trimmed)
    } catch {
      return text
    }
    if ((Array.isArray(parsed) && types.includes('array')) || (isRecord(parsed) && types.includes('object'))) {
      rules.push('json-string')
      return normalForm(schema, parsed, rules)
    }
  }
  return text
}

function fromRecord(schema, value: Record<string, unknown>, rules: ArgRule[]) {
  const properties: Record<string, any> = schema.properties
  const declared = Object.keys(properties)
  const required = new Set(Array.isArray(schema.required) ? schema.required : [])
  let out = value
  const change = (apply: (copy: Record<string, unknown>) => void) => {
    if (out === value) out = { ...value }
    apply(out)
  }
  if (schema.additionalProperties === false) {
    for (const key of Object.keys(value)) {
      if (Object.hasOwn(properties, key)) continue
      const target = onlySameSpelling(declared, key)
      if (target === undefined || Object.hasOwn(out, target)) continue
      change((copy) => {
        copy[target] = copy[key]
        delete copy[key]
      })
      rules.push('key-form')
    }
  }
  for (const name of declared) {
    if (!Object.hasOwn(out, name)) continue
    const inner = out[name]
    if (inner === null && !required.has(name) && !accepts(properties[name], null)) {
      change(copy => delete copy[name])
      rules.push('optional-null')
      continue
    }
    const next = normalForm(properties[name], inner, rules)
    if (next !== inner) change((copy) => { copy[name] = next })
  }
  return out
}

// The value with every spelling change applied that its schema allows; the input is
// never changed, and an unchanged value comes back as the same object.
export function normalForm(schema, value, rules: ArgRule[] = []) {
  if (!isRecord(schema)) return value
  if (typeof value === 'string') return fromString(schema, value, rules)
  if (Array.isArray(value)) {
    if (!isRecord(schema.items)) return value
    const items = value.map(item => normalForm(schema.items, item, rules))
    return items.some((item, at) => item !== value[at]) ? items : value
  }
  if (isRecord(value) && isRecord(schema.properties)) return fromRecord(schema, value, rules)
  return value
}

// Arguments the schema already accepts come back unchanged; rewritten arguments come
// back only when the schema accepts them, otherwise the original arguments do.
export function normalArgs(schema, args): { args: unknown, rules: ArgRule[] } {
  if (!isRecord(schema) || !isRecord(args) || accepts(schema, args)) return { args, rules: [] }
  const rules: ArgRule[] = []
  const candidate = normalForm(schema, args, rules)
  if (rules.length === 0 || !accepts(schema, candidate)) return { args, rules: [] }
  return { args: candidate, rules }
}

export function install(rt) {
  const { ctx } = rt
  ctx.on('tools/execute', function normalizeArgs(exec, next) {
    const schema = ctx.tools?.get?.(exec.name, exec.agent)?.parameters
    const { args, rules } = normalArgs(schema, exec.arguments)
    if (rules.length > 0) {
      exec.arguments = args
      ctx.logger.info('normalized the arguments of %s: %s', exec.name, [...new Set(rules)].join(', '))
    }
    return next()
  })
}

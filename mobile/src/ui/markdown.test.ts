import assert from 'node:assert/strict'
import test from 'node:test'
import { inlineMarkdown } from './markdown.ts'

test('Board markdown renders bold without exposing delimiters', () => {
  const spans = inlineMarkdown('**Đồng ý**')
  assert.deepEqual(spans, [{ text: 'Đồng ý', bold: true }])
  assert.equal(spans.some(span => span.text.includes('**')), false)
})

test('Board markdown renders asterisks and underscores as italic', () => {
  assert.deepEqual(inlineMarkdown('*abc*'), [{ text: 'abc', italic: true }])
  assert.deepEqual(inlineMarkdown('_abc_'), [{ text: 'abc', italic: true }])
})

test('Board markdown renders inline code and preserves its contents', () => {
  assert.deepEqual(inlineMarkdown('`code`'), [{ text: 'code', code: true }])
  assert.deepEqual(inlineMarkdown('`**literal**`'), [{ text: '**literal**', code: true }])
})

test('Board markdown preserves plain text, empty input and unmatched delimiters', () => {
  assert.deepEqual(inlineMarkdown('One line\nAnother line'), [{ text: 'One line\nAnother line' }])
  assert.deepEqual(inlineMarkdown(''), [])
  assert.deepEqual(inlineMarkdown('**'), [{ text: '**' }])
  assert.deepEqual(inlineMarkdown('An **unclosed span'), [{ text: 'An **unclosed span' }])
})

test('Board markdown combines nested styles and only enables web links', () => {
  assert.deepEqual(inlineMarkdown('**Review [*this*](https://example.com)**'), [
    { text: 'Review ', bold: true },
    { text: 'this', bold: true, italic: true, href: 'https://example.com' },
  ])
  assert.deepEqual(inlineMarkdown('[unsafe](javascript:alert)'), [{ text: 'unsafe' }])
})

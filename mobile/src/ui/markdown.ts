import { Lexer, type Token, type Tokens } from 'marked'

interface MarkdownStyle {
  bold?: boolean
  italic?: boolean
  code?: boolean
  href?: string
}

interface MarkdownSpan extends MarkdownStyle {
  text: string
}

function appendSpans(tokens: Token[], style: MarkdownStyle, spans: MarkdownSpan[]) {
  for (const token of tokens) {
    switch (token.type) {
      case 'strong':
        appendSpans((token as Tokens.Strong).tokens, { ...style, bold: true }, spans)
        break
      case 'em':
        appendSpans((token as Tokens.Em).tokens, { ...style, italic: true }, spans)
        break
      case 'codespan':
        spans.push({ ...style, text: (token as Tokens.Codespan).text, code: true })
        break
      case 'link': {
        const { href, tokens } = token as Tokens.Link
        appendSpans(tokens, /^https?:\/\//i.test(href) ? { ...style, href } : style, spans)
        break
      }
      case 'br':
        spans.push({ ...style, text: '\n' })
        break
      case 'text':
      case 'escape':
        spans.push({ ...style, text: (token as Tokens.Text | Tokens.Escape).text })
        break
      default:
        spans.push({ ...style, text: token.raw })
    }
  }
}

export function inlineMarkdown(text: string): MarkdownSpan[] {
  const spans: MarkdownSpan[] = []
  appendSpans(Lexer.lexInline(text), {}, spans)
  return spans
}

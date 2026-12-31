// Turns what someone wrote into parts that Vue shows as text. Never HTML: it comes from someone else, and this page has the
// microphone (docs/messages-design.md, 2.5).

export type Part =
  | { kind: 'text' | 'code' | 'block'; text: string }
  | { kind: 'link'; text: string; href: string }
  | { kind: 'bold' | 'italic'; parts: Part[] }

const PATTERN = new RegExp(
  [
    /```\n?(?<block>[^]+?)```/,
    /`(?<code>[^`\n]+)`/,
    /(?<link>\bhttps?:\/\/[^\s<>"]+)/,
    /\*\*(?<bold>[^\s*](?:[^]*?\S)??)\*\*(?!\*)/,
    /(?<!\w)\*(?<star>[^\s*](?:[^*\n]*[^\s*])?)\*(?!\w)/,
    /(?<!\w)_(?<line>[^\s_](?:[^\n]*?[^\s_])??)_(?!\w)/,
  ].map((r) => r.source).join('|'),
  'gi',
)

/** The full stop after an address isn't part of it, nor is a bracket that was opened before it. */
function trimmed(link: string): string {
  for (;;) {
    const last = link[link.length - 1]!
    const opened = link.includes('(') && link.split('(').length >= link.split(')').length
    if (/[.,;:!?'*_]/.test(last) || (last === ')' && !opened)) link = link.slice(0, -1)
    else return link
  }
}

function address(text: string): string | null {
  try {
    const url = new URL(text)
    return url.protocol === 'http:' || url.protocol === 'https:' ? url.href : null
  } catch {
    return null
  }
}

export function parse(text: string): Part[] {
  const parts: Part[] = []
  let from = 0
  const plain = (to: number): void => {
    if (to > from) parts.push({ kind: 'text', text: text.slice(from, to) })
  }
  for (const found of text.matchAll(PATTERN)) {
    const g = found.groups!
    let end = found.index + found[0].length
    let part: Part
    if (g.block !== undefined) part = { kind: 'block', text: g.block }
    else if (g.code !== undefined) part = { kind: 'code', text: g.code }
    else if (g.link !== undefined) {
      const link = trimmed(g.link)
      const href = address(link)
      if (!href) continue
      part = { kind: 'link', text: link, href }
      end = found.index + link.length
    } else if (g.bold !== undefined) part = { kind: 'bold', parts: parse(g.bold) }
    else part = { kind: 'italic', parts: parse((g.star ?? g.line)!) }
    plain(found.index)
    parts.push(part)
    from = end
  }
  plain(text.length)
  return parts
}

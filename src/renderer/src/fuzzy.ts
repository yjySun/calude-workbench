export interface TextRange {
  start: number
  end: number
}

export interface TextMatch {
  ranges: TextRange[]
  score: number
}

export interface SnippetSegment {
  text: string
  hit: boolean
}

export interface SnippetResult {
  segments: SnippetSegment[]
  text: string
}

/** 按顺序子序列匹配一个词，返回逐字符合并后的高亮区间 */
function subsequenceRanges(hay: string, token: string, from: number): TextRange[] | null {
  const ranges: TextRange[] = []
  let pos = from
  for (let i = 0; i < token.length; i++) {
    const idx = hay.indexOf(token[i], pos)
    if (idx < 0) return null
    const last = ranges[ranges.length - 1]
    if (last && last.end === idx) last.end = idx + 1
    else ranges.push({ start: idx, end: idx + 1 })
    pos = idx + 1
  }
  return ranges
}

/**
 * 模糊匹配：查询按空格拆成多个词，每个词按顺序作用在文本上；
 * 优先精确子串匹配，找不到再退化为顺序子序列匹配（字符依次出现即可）。
 */
export function matchText(text: string, query: string): TextMatch | null {
  const tokens = query.trim().toLowerCase().split(/\s+/).filter(Boolean)
  if (tokens.length === 0 || !text) return null
  const lowered = text.toLowerCase()
  const hay = lowered.length === text.length ? lowered : text
  const ranges: TextRange[] = []
  let cursor = 0
  let score = 0
  for (const token of tokens) {
    const exact = hay.indexOf(token, cursor)
    if (exact >= 0) {
      ranges.push({ start: exact, end: exact + token.length })
      cursor = exact + token.length
      score += token.length * 2
      continue
    }
    const fuzzy = subsequenceRanges(hay, token, cursor)
    if (!fuzzy) return null
    ranges.push(...fuzzy)
    cursor = fuzzy[fuzzy.length - 1].end
    score += 1
  }
  return { ranges, score }
}

/** 以首个匹配为中心截取摘要，切成可用于渲染高亮的片段 */
export function buildSnippet(
  text: string,
  ranges: TextRange[],
  before = 24,
  after = 48
): SnippetResult {
  if (ranges.length === 0) {
    const plain = text.slice(0, before + after).replace(/\s+/g, ' ')
    return { segments: plain ? [{ text: plain, hit: false }] : [], text: plain }
  }
  const first = ranges[0]
  const last = ranges[ranges.length - 1]
  const start = Math.max(0, first.start - before)
  const end = Math.min(text.length, last.end + after)
  const segments: SnippetSegment[] = []

  const push = (raw: string, hit: boolean): void => {
    const normalized = raw.replace(/\s+/g, ' ')
    if (!normalized) return
    const prev = segments[segments.length - 1]
    if (prev && prev.hit === hit) prev.text += normalized
    else segments.push({ text: normalized, hit })
  }

  if (start > 0) push('…', false)
  let cursor = start
  for (const range of ranges) {
    const s = Math.max(range.start, start)
    const e = Math.min(range.end, end)
    if (e <= s) continue
    if (s > cursor) push(text.slice(cursor, s), false)
    push(text.slice(s, e), true)
    cursor = Math.max(cursor, e)
  }
  if (cursor < end) push(text.slice(cursor, end), false)
  if (end < text.length) push('…', false)

  return { segments, text: segments.map((seg) => seg.text).join('') }
}

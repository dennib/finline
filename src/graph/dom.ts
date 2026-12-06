// DOM helpers: the panel builds every node with createElement, never innerHTML.

export function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls: string, text?: string): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag)
  if (cls) node.className = cls
  if (text !== undefined) node.textContent = text
  return node
}

export function svg<K extends keyof SVGElementTagNameMap>(
  tag: K,
  attrs: Record<string, string | number>
): SVGElementTagNameMap[K] {
  const node = document.createElementNS('http://www.w3.org/2000/svg', tag)
  for (const [key, value] of Object.entries(attrs)) node.setAttribute(key, String(value))
  return node
}

/** Splits a search query into lowercased, deduplicated terms (`"quoted phrases"` stay whole). */
export function searchTerms(query: string): string[] {
  const needles: string[] = []
  for (const [, quoted, word] of query.matchAll(/"([^"]*)"?|(\S+)/g)) {
    const term = (quoted ?? word).trim().toLowerCase()
    if (term && !needles.includes(term)) needles.push(term)
  }
  return needles
}

/** `text` as text nodes, with every occurrence of each term in `query` (ignoring case) in a `mark.match`. */
export function highlight(text: string, query: string): (Node | string)[] {
  if (!query) return [text]
  const needles = searchTerms(query)
  if (needles.length === 0) return [text]
  const haystack = text.toLowerCase()
  const hits: Array<[number, number]> = []
  for (const needle of needles) {
    for (let at = haystack.indexOf(needle); at >= 0; at = haystack.indexOf(needle, at + needle.length)) {
      hits.push([at, at + needle.length])
    }
  }
  if (hits.length === 0) return [text]
  // Sort and merge overlapping/adjacent ranges so each matched span becomes one <mark>.
  hits.sort((a, b) => a[0] - b[0] || b[1] - a[1])
  const merged: Array<[number, number]> = [hits[0]]
  for (let i = 1; i < hits.length; i++) {
    const prev = merged[merged.length - 1]
    if (hits[i][0] <= prev[1]) prev[1] = Math.max(prev[1], hits[i][1])
    else merged.push(hits[i])
  }
  const parts: (Node | string)[] = []
  let from = 0
  for (const [start, end] of merged) {
    if (start > from) parts.push(text.slice(from, start))
    parts.push(el('mark', 'match', text.slice(start, end)))
    from = end
  }
  if (from < text.length) parts.push(text.slice(from))
  return parts
}

/** A 16×16 stroked icon from one path. */
export function icon(d: string, cls = ''): SVGSVGElement {
  const node = svg('svg', { viewBox: '0 0 16 16', 'aria-hidden': 'true' })
  if (cls) node.setAttribute('class', cls)
  node.append(svg('path', { d }))
  return node
}

export const ICONS = {
  close: 'M4 4l8 8M12 4l-8 8',
  more: 'M3.5 8h.01M8 8h.01M12.5 8h.01',
  fetch: 'M8 2.5v8M4.5 7.5L8 11l3.5-3.5M3 13.5h10',
  pull: 'M8 2.5v9M4.5 8L8 11.5 11.5 8',
  push: 'M8 13.5v-9M4.5 8L8 4.5 11.5 8',
  stash: 'M2.5 3.5h11v3h-11zM3.5 6.5v6h9v-6M6.5 9.5h3',
  warning: 'M8 2.5l6 11H2zM8 7v3M8 12h.01',
  check: 'M3.5 8.5l3 3 6-7',
  switch: 'M3 5.5h9.5M10 3l2.5 2.5L10 8M13 10.5H3.5M6 8l-2.5 2.5L6 13'
}

const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)')
/** False when the system asks for reduced motion. */
export const moving = () => !reducedMotion.matches

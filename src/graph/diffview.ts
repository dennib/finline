// The diff view: one file's diff inside the panel, in place of the commit list. The worker sends
// the patch (`file.diff`); ../diff.ts lays it out in one column, or old and new side by side when
// the panel is wide enough, and ../highlight.ts colours the code. Read-only: Back or Escape
// returns to the list.
import {
  changeRuns,
  lineRuns,
  onlySide,
  parsePatch,
  splitRows,
  unifiedLines,
  wordDiff,
  type Cell,
  type Row,
  type Run,
  type Segment,
  type UnifiedLine
} from '../diff.ts'
import { highlightLine, languageOf, mergeSegments, type Language, type LineState, type Token } from '../highlight.ts'
import { WORKTREE_REV } from '../target.ts'
import type { DiffLoad, DiffTarget, FileDiff } from '../types.ts'
import { el, icon } from './dom.ts'
import { orca } from './frame.ts'
import { tooltip } from './overlay.ts'

/** From this width the view shows old and new side by side; narrower, one column. */
const SPLIT_FROM = 640
// A line this long is minified or generated: colouring it costs more than it tells.
const MAX_COLOURED = 2000

const PATHS = {
  back: 'M9.5 3.5L5 8l4.5 4.5',
  prev: 'M4 10l4-4 4 4',
  next: 'M4 6l4 4 4-4'
}

export interface DiffRequest extends DiffTarget {
  /** The repository, as `graph.load` returned it. */
  path: string
}

export interface DiffView {
  node: HTMLElement
  /** Shows a file's diff; `returnFocus` gets the focus back when the view closes. */
  open(request: DiffRequest, returnFocus?: HTMLElement): void
  close(): void
  isOpen(): boolean
  /** Reloads a diff of the uncommitted changes of `path`; a commit's diff never changes. */
  refreshWorktree(path: string): void
}

/** One file's side of the diff: its language, and the state its next line starts in. */
interface Side {
  lang: Language | null
  state: LineState
}

const short = (rev: string) => rev.slice(0, 7)

/** The tokens of one line, carrying the side's state to its next line. */
function colour(side: Side, text: string): Token[] {
  if (!side.lang || text.length > MAX_COLOURED) return [{ text, kind: null }] as Token[]
  const lit = highlightLine(side.lang, text, side.state)
  side.state = lit.state
  return lit.tokens
}

/** A line's code: syntax colours, with the changed parts of a modified line marked. */
function codeSpan(kind: Cell['kind'], tokens: Token[], segments: Segment[] | null): HTMLElement {
  const code = el('span', `dv-code ${kind}`)
  for (const piece of mergeSegments(tokens, segments)) {
    const cls = `${piece.kind ? `t-${piece.kind}` : ''}${piece.changed ? ' chg' : ''}`.trim()
    code.append(cls ? el('span', cls, piece.text) : piece.text)
  }
  return code
}

const number = (kind: Cell['kind'] | 'empty', no: number | null) => el('span', `dv-no ${kind}`, no === null ? '' : String(no))

export function createDiffView(options: { onToggle(open: boolean): void }): DiffView {
  const node = el('section', 'diffview')
  node.hidden = true
  node.setAttribute('aria-label', 'Diff')

  const button = (path: string, label: string) => {
    const b = el('button', 'icon')
    b.type = 'button'
    b.setAttribute('aria-label', label)
    b.append(icon(path))
    tooltip(b, () => ({ label }))
    return b
  }
  const backEl = button(PATHS.back, 'Back to the commits (Esc)')
  const pathEl = el('span', 'dv-path')
  const statEl = el('span', 'dv-stat')
  const navEl = el('span', 'dv-nav')
  const prevEl = button(PATHS.prev, 'Previous change')
  const countEl = el('span', 'dv-count')
  countEl.setAttribute('aria-live', 'polite')
  const nextEl = button(PATHS.next, 'Next change')
  navEl.append(prevEl, countEl, nextEl)
  const bar = el('div', 'dv-bar')
  bar.append(backEl, pathEl, statEl, el('span', 'dv-spacer'), navEl)

  const sidesEl = el('div', 'dv-sides')
  const oldSideEl = el('span', 'dv-side')
  const newSideEl = el('span', 'dv-side')
  sidesEl.append(oldSideEl, newSideEl)
  const bannerEl = el('div', 'dv-banner')
  bannerEl.setAttribute('role', 'status')
  const bodyEl = el('div', 'dv-body')
  const rowsEl = el('div', 'dv-rows')
  rowsEl.tabIndex = 0
  rowsEl.setAttribute('aria-label', 'Diff')
  const mapEl = el('div', 'dv-map')
  mapEl.setAttribute('aria-hidden', 'true')
  const trackEl = el('div', 'dv-track')
  mapEl.append(trackEl)
  bodyEl.append(rowsEl, mapEl)
  const noticeEl = el('div', 'dv-notice')
  noticeEl.setAttribute('role', 'status')
  node.append(bar, sidesEl, bannerEl, bodyEl, noticeEl)

  let request: DiffRequest | null = null
  let returnTo: HTMLElement | null = null
  let shown: FileDiff | null = null
  let split = false
  let seq = 0
  /** The element of each row or line, gaps included, in the order the runs index. */
  let rowNodes: HTMLElement[] = []
  let runs: Run[] = []
  /** First row of each run of changed lines, for previous/next. */
  let changes: HTMLElement[] = []
  let current = -1
  const viewEl = el('div', 'dv-view')

  function showNotice(text: string, retry = false): void {
    bodyEl.hidden = true
    sidesEl.hidden = true
    navEl.hidden = true
    noticeEl.replaceChildren(el('p', '', text))
    if (retry) {
      const again = el('button', 'dv-button', 'Retry')
      again.type = 'button'
      again.addEventListener('click', () => void load(true))
      noticeEl.append(again)
    }
    noticeEl.hidden = false
  }

  function renderPath(file: string, from?: string): void {
    const parts = (path: string): Node[] => {
      const cut = path.lastIndexOf('/') + 1
      return [el('span', 'dir', path.slice(0, cut)), el('span', 'base', path.slice(cut))]
    }
    pathEl.replaceChildren(...(from ? [...parts(from), el('span', 'arrow', '→')] : []), ...parts(file))
    pathEl.title = from ? `${from} → ${file}` : file
  }

  /** Two columns: old on the left, new on the right; `only` draws one side across the width. */
  function renderSplit(rows: Row[], old: Side, fresh: Side, only: 'old' | 'new' | null): void {
    const fragment = document.createDocumentFragment()
    let inChange = false
    for (const row of rows) {
      if (row.gap) {
        const gap = el('div', 'dv-gap', '⋯')
        rowNodes.push(gap)
        fragment.append(gap)
        inChange = false
        // Lines were left out: what the next one starts inside of is unknown.
        old.state = null
        fresh.state = null
        continue
      }
      const { left, right } = row
      const line = el('div', 'dv-row')
      // A removed line beside an added one is one line that changed: mark what differs inside it.
      const words = left && right && left.kind === 'del' ? wordDiff(left.text, right.text) : null
      const cell = (c: Cell | null, side: Side, segments: Segment[] | null) =>
        c ? [number(c.kind, c.no), codeSpan(c.kind, colour(side, c.text), segments)] : [number('empty', null), el('span', 'dv-code empty')]
      if (only !== 'new') line.append(...cell(left, old, words?.left ?? null))
      if (only !== 'old') line.append(...cell(right, fresh, words?.right ?? null))
      rowNodes.push(line)
      const changed = left?.kind !== 'context'
      if (changed && !inChange) changes.push(line)
      inChange = changed
      fragment.append(line)
    }
    rowsEl.replaceChildren(fragment)
  }

  /** One column: each change's removed lines, then its added ones, with both line numbers. */
  function renderUnified(lines: UnifiedLine[], old: Side, fresh: Side, only: 'old' | 'new' | null): void {
    const fragment = document.createDocumentFragment()
    let inChange = false
    for (const line of lines) {
      if (line.gap) {
        const gap = el('div', 'dv-gap', '⋯')
        rowNodes.push(gap)
        fragment.append(gap)
        inChange = false
        old.state = null
        fresh.state = null
        continue
      }
      let tokens: Token[]
      let segments: Segment[] | null = null
      if (line.kind === 'context') {
        // A context line is in both files: keep both sides' state in step, show the new one.
        colour(old, line.text)
        tokens = colour(fresh, line.text)
      } else if (line.kind === 'del') {
        tokens = colour(old, line.text)
        segments = line.pair === null ? null : (wordDiff(line.text, line.pair)?.left ?? null)
      } else {
        tokens = colour(fresh, line.text)
        segments = line.pair === null ? null : (wordDiff(line.pair, line.text)?.right ?? null)
      }
      const row = el('div', `dv-line ${line.kind}`)
      if (only !== 'new') row.append(number(line.kind, line.oldNo))
      if (only !== 'old') row.append(number(line.kind, line.newNo))
      row.append(codeSpan(line.kind, tokens, segments))
      rowNodes.push(row)
      const changed = line.kind !== 'context'
      if (changed && !inChange) changes.push(row)
      inChange = changed
      fragment.append(row)
    }
    rowsEl.replaceChildren(fragment)
  }

  // ---- Overview: where the changes are, beside the scrollbar ---------------------------------

  /**
   * A mark per run of changes at its place in the file: red removed, green added, half and half
   * for changed lines. Lines wrap, so places come from where the rows really are.
   */
  function drawMap(): void {
    const first = rowNodes[0]
    const last = rowNodes[rowNodes.length - 1]
    if (!first || !last || bodyEl.hidden || node.hidden) return
    const top = first.getBoundingClientRect().top
    const total = last.getBoundingClientRect().bottom - top
    if (total <= 0) return
    const track = Math.min(mapEl.clientHeight, total)
    trackEl.style.height = `${track}px`
    const marks = runs.map((run) => {
      const from = rowNodes[run.from].getBoundingClientRect().top - top
      const to = rowNodes[run.to - 1].getBoundingClientRect().bottom - top
      const mark = el('div', `dv-mark ${run.kind}`)
      mark.style.top = `${(from / total) * track}px`
      mark.style.height = `${Math.max(2, ((to - from) / total) * track)}px`
      return mark
    })
    trackEl.replaceChildren(...marks, viewEl)
    placeView()
  }

  /** The part of the file on screen, as a frame over the marks. */
  function placeView(): void {
    const { scrollTop, scrollHeight, clientHeight } = rowsEl
    const track = trackEl.clientHeight
    viewEl.hidden = scrollHeight <= clientHeight
    viewEl.style.top = `${(scrollTop / scrollHeight) * track}px`
    viewEl.style.height = `${(clientHeight / scrollHeight) * track}px`
  }

  /** A press or drag on the overview brings that place of the file to the middle of the view. */
  function scrollToMap(event: PointerEvent): void {
    const box = trackEl.getBoundingClientRect()
    const ratio = Math.min(1, Math.max(0, (event.clientY - box.top) / box.height))
    rowsEl.scrollTop = ratio * rowsEl.scrollHeight - rowsEl.clientHeight / 2
  }

  mapEl.addEventListener('pointerdown', (event) => {
    mapEl.setPointerCapture(event.pointerId)
    scrollToMap(event)
  })
  mapEl.addEventListener('pointermove', (event) => {
    if (mapEl.hasPointerCapture(event.pointerId)) scrollToMap(event)
  })
  rowsEl.addEventListener('scroll', placeView, { passive: true })

  function goTo(index: number, smooth = true): void {
    if (changes.length === 0) return
    current = (index + changes.length) % changes.length
    countEl.textContent = `${current + 1} / ${changes.length}`
    changes[current].scrollIntoView({ block: 'center', behavior: smooth ? 'smooth' : 'auto' })
  }

  function render(diff: FileDiff, keepScroll: boolean): void {
    shown = diff
    renderPath(diff.file, diff.from)
    const patch = parsePatch(diff.patch)
    const rows = splitRows(patch.hunks)
    const count = (kind: Cell['kind']) =>
      rows.reduce((sum, row) => sum + (row.gap ? 0 : Number(row.left?.kind === kind) + Number(row.right?.kind === kind)), 0)
    statEl.replaceChildren(el('span', 'plus', `+${count('add')}`), el('span', 'minus', `-${count('del')}`))
    statEl.hidden = patch.binary

    const notes: string[] = []
    if (diff.truncated) notes.push('This diff is too big to show whole: it stops early.')
    else if (diff.partial) notes.push('This file is too big to show whole: only the changed parts are here.')
    bannerEl.textContent = notes.join(' ')
    bannerEl.hidden = notes.length === 0

    if (patch.binary) return showNotice('Binary file: there is no text to compare.')
    if (rows.length === 0) {
      return showNotice(diff.truncated ? 'The changed lines are too long to show here.' : 'No changes to the content of this file.')
    }

    // A file with lines on one side only is drawn alone; two sides go side by side when they fit.
    const only = onlySide(rows)
    split = only === null && node.clientWidth >= SPLIT_FROM
    const newName = diff.newRev ? short(diff.newRev) : 'Uncommitted changes'
    const oldName = diff.oldRev ? short(diff.oldRev) : 'Not present'
    if (only === 'old') {
      oldSideEl.textContent = `Deleted · was in ${diff.oldRev ? short(diff.oldRev) : '?'}`
    } else if (only === 'new') {
      newSideEl.textContent = `${diff.from ? 'Renamed, no changes' : 'New file'} · ${newName}`
    } else if (split) {
      oldSideEl.textContent = oldName
      newSideEl.textContent = newName
    } else {
      newSideEl.textContent = `${oldName} → ${newName}`
    }
    oldSideEl.hidden = only === 'new' || (only === null && !split)
    newSideEl.hidden = only === 'old'
    sidesEl.classList.toggle('single', !split)

    const top = rowsEl.scrollTop
    const lang = languageOf(diff.file)
    const old: Side = { lang: diff.from ? languageOf(diff.from) : lang, state: null }
    const fresh: Side = { lang, state: null }
    rowNodes = []
    changes = []
    const lastNo = rows.reduce((max, row) => (row.gap ? max : Math.max(max, row.left?.no ?? 0, row.right?.no ?? 0)), 1)
    rowsEl.style.setProperty('--no-w', `${String(lastNo).length + 2}ch`)
    rowsEl.classList.toggle('split', split)
    rowsEl.classList.toggle('single', only !== null)
    if (split) {
      renderSplit(rows, old, fresh, only)
      runs = changeRuns(rows)
    } else {
      const lines = unifiedLines(rows)
      renderUnified(lines, old, fresh, only)
      runs = lineRuns(lines)
    }
    noticeEl.hidden = true
    sidesEl.hidden = false
    bodyEl.hidden = false
    drawMap()
    // One block of added or removed lines is all there is: nothing to step through.
    navEl.hidden = changes.length === 0 || only !== null
    if (keepScroll) {
      rowsEl.scrollTop = top
      current = Math.min(current, changes.length - 1)
      countEl.textContent = changes.length > 0 ? `${Math.max(current, 0) + 1} / ${changes.length}` : ''
    } else {
      current = -1
      goTo(0, false)
    }
  }

  /** `again` reloads what is on screen (the uncommitted changes moved), keeping the scroll. */
  async function load(again: boolean): Promise<void> {
    if (!request) return
    const mine = ++seq
    const { path, rev, file, from } = request
    if (!again) {
      renderPath(file, from)
      statEl.hidden = true
      bannerEl.hidden = true
      showNotice('Loading…')
    }
    let result: DiffLoad
    try {
      result = await orca.plugin.request('file.diff', { path, rev, file, ...(from === undefined ? {} : { from }) })
    } catch (error) {
      const e = error as { code?: string; message?: string }
      result = { ok: false, message: `${e.code ?? 'error'}: ${e.message ?? String(error)}` }
    }
    if (mine !== seq || node.hidden) return
    if (!result.ok) return showNotice(result.message, true)
    render(result.diff, again && !bodyEl.hidden)
  }

  // Resizing rewraps the lines, which moves every change, and may switch one column for two.
  let frame = 0
  new ResizeObserver(() => {
    cancelAnimationFrame(frame)
    frame = requestAnimationFrame(() => {
      if (node.hidden || !shown || bodyEl.hidden) return
      const wants = onlySide(splitRows(parsePatch(shown.patch).hunks)) === null && node.clientWidth >= SPLIT_FROM
      if (wants !== split) render(shown, true)
      else drawMap()
    })
  }).observe(node)

  /** Code in the font of Orca's own editor, when the host can tell. */
  async function applyTypography(): Promise<void> {
    // Orca before 1.4.257 has no such method: the stylesheet's monospace stack stands.
    if (!orca.host.has?.('editor.readTypography')) return
    try {
      const t = await orca.host.call('editor.readTypography', {})
      if (t?.cssFontFamily) node.style.setProperty('--code-font', t.cssFontFamily)
      if (t?.fontSize) node.style.setProperty('--code-size', `${t.fontSize}px`)
    } catch {
      // An older host: the stylesheet's monospace stack stands.
    }
  }
  void applyTypography()
  try {
    orca.on('editor.typography.changed', () => void applyTypography())
  } catch {
    // Not every host delivers this event to panels.
  }

  function close(): void {
    if (node.hidden) return
    seq++
    request = null
    shown = null
    node.hidden = true
    rowsEl.replaceChildren()
    options.onToggle(false)
    if (returnTo?.isConnected) returnTo.focus()
    returnTo = null
  }

  backEl.addEventListener('click', close)
  prevEl.addEventListener('click', () => goTo(current - 1))
  nextEl.addEventListener('click', () => goTo(current + 1))
  // Escape goes back to the list. A menu or dialog that handled it already marked it; marking it
  // here keeps the panel's own Escape (which closes the details) from acting too, since this
  // listener is added first.
  document.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape' || node.hidden || event.defaultPrevented) return
    event.preventDefault()
    close()
  })

  return {
    node,
    open(next: DiffRequest, focus?: HTMLElement): void {
      request = next
      returnTo = focus ?? null
      shown = null
      if (node.hidden) {
        node.hidden = false
        options.onToggle(true)
      }
      void load(false)
      rowsEl.focus({ preventScroll: true })
    },
    close,
    isOpen: () => !node.hidden,
    refreshWorktree(path: string): void {
      if (request?.rev === WORKTREE_REV && request.path === path && !node.hidden) void load(true)
    }
  }
}

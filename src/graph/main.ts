// Finline graph panel: an isolated HTML frame that draws the commit graph in SVG beside the
// commit list. It talks to the worker with orca.plugin.request and refreshes when the worker
// posts `repo.changed` or Orca reports `workspace.changed`. Git actions live in actions.ts.
import { edgePath, layoutGraph, type Layout } from '../layout.ts'
import type {
  Candidate,
  Commit,
  CommitDetails,
  DetailsLoad,
  FileChange,
  GraphLoad,
  Ref,
  RepoInfo,
  RepoStatus,
  SearchScope,
  Stash,
  StatusLoad,
  WorktreeChanges,
  WorktreeLoad
} from '../types.ts'
import { commitMenu, createToolbar, initActions, initBranchSwitcher, refMenu, renderBanner, stashMenu, worktreeMenu } from './actions.ts'
import { el, highlight, icon, ICONS, moving, searchTerms, svg } from './dom.ts'
import { orca } from './frame.ts'
import { openMenu, tooltip, type MenuEntry } from './overlay.ts'

const PAGE = 200
const ROW_H = 24
const COL_W = 14
const PAD_X = 10
const NODE_R = 4
const LANE_COLORS = 8
const PINS_KEY = 'finline.pins'
const MAX_PINS = 200

const $ = <T extends Element>(id: string) => document.getElementById(id) as unknown as T
const repoEl = $<HTMLElement>('repo')
const branchEl = $<HTMLButtonElement>('branch')
const branchNameEl = $<HTMLElement>('branch-name')
const refreshEl = $<HTMLButtonElement>('refresh')
const messageEl = $<HTMLElement>('message')
const listEl = $<HTMLElement>('list')
const graphEl = $<SVGSVGElement>('graph')
const rowsEl = $<HTMLElement>('rows')
const moreEl = $<HTMLElement>('more')
const detailsEl = $<HTMLElement>('details')
const bannerEl = $<HTMLElement>('banner')
const searchToggleEl = $<HTMLButtonElement>('search-toggle')
const searchBarEl = $<HTMLElement>('search-bar')
const searchInputEl = $<HTMLInputElement>('search-input')
const searchScopeEl = $<HTMLButtonElement>('search-scope')
const searchCountEl = $<HTMLElement>('search-count')
const searchCloseEl = $<HTMLButtonElement>('search-close')

let repo: RepoInfo | null = null
/** Commits loaded so far, in `git log` order; paging counts these. */
let commits: Commit[] = []
/** Every stash of the repo; each gets a row above the commit it was made on. */
let stashes: Stash[] = []
/** What the list shows: the uncommitted-changes row, when there is one, then `commits`. */
let rows: Commit[] = []
let hasMore = false
let selected: string | null = null
let seq = 0
let loading = false
let loadingMore = false
/** The search typed in the field, trimmed; empty shows the graph. */
let query = ''
/** The search `commits` answers; behind `query` while its results are on the way. */
let shownQuery = ''
/** Whether search covers all branches or only the current branch (HEAD). */
let searchScope: SearchScope = 'all'
let shownScope: SearchScope = 'all'
/** Collapsed branch group keys in the current search results. */
const collapsedGroups = new Set<string>()
/** The graph as it was before the search results replaced it, to bring it back at once. */
let graphBefore: { commits: Commit[]; stashes: Stash[]; hasMore: boolean; scrollTop: number } | null = null

// ---- Pinning: which repo a workspace is, when name + branch match several ---------------------
// readContext has no workspace id, but terminal ids are unique, so the pin is keyed by them.

function readPins(): Record<string, string> {
  try {
    return JSON.parse(localStorage.getItem(PINS_KEY) ?? '{}') ?? {}
  } catch {
    return {}
  }
}

function writePins(pins: Record<string, string>): void {
  const keys = Object.keys(pins)
  for (const key of keys.slice(0, Math.max(0, keys.length - MAX_PINS))) delete pins[key]
  try {
    localStorage.setItem(PINS_KEY, JSON.stringify(pins))
  } catch {
    // Storage unavailable: the person picks again next time.
  }
}

async function terminalIds(): Promise<string[]> {
  try {
    const context = await orca.host.call('workspace.readContext', {})
    return context ? context.terminals.map((t: { id: string }) => t.id) : []
  } catch {
    return []
  }
}

let sessionPick: string | null = null

async function pinnedPath(): Promise<string | null> {
  const pins = readPins()
  for (const id of await terminalIds()) if (pins[id]) return pins[id]
  return sessionPick
}

async function pin(path: string): Promise<void> {
  const pins = readPins()
  for (const id of await terminalIds()) pins[id] = path
  writePins(pins)
}

/** True when the shown repo came from a pick, so it can be picked again. */
let pickedRepo = false

/** Forgets this workspace's pick: the graph follows the focused workspace again, or the picker returns if it is ambiguous. */
async function unpin(): Promise<void> {
  const pins = readPins()
  for (const id of await terminalIds()) delete pins[id]
  writePins(pins)
  sessionPick = null
  await refresh()
}

// ---- Loading -------------------------------------------------------------------------------

async function request(input: { limit: number; skip: number }, search: string, scope: SearchScope): Promise<GraphLoad> {
  const preferred = await pinnedPath()
  // The host refuses keys whose value is undefined, so add optional fields only when set.
  return orca.plugin.request('graph.load', {
    ...input,
    ...(preferred ? { preferredPath: preferred } : {}),
    ...(search ? { query: search } : {}),
    ...(search && scope === 'current' ? { scope } : {})
  })
}

/** Reloads from the top, keeping as many commits as are already shown. */
async function refresh(): Promise<void> {
  const mine = ++seq
  const search = query
  const scope = searchScope
  setLoading(true)
  try {
    // A new search or scope starts with one page.
    const same = search === shownQuery && (!search || scope === shownScope)
    const result = await request({ skip: 0, limit: same ? Math.max(PAGE, commits.length) : PAGE }, search, scope)
    if (mine !== seq) return
    await apply(result, false, search, scope, mine)
  } catch (error) {
    if (mine === seq) {
      searchCountEl.textContent = ''
      showError(error)
    }
  } finally {
    if (mine === seq) setLoading(false)
  }
}

async function loadMore(): Promise<void> {
  if (!hasMore || loading || loadingMore || query !== shownQuery || (query && searchScope !== shownScope)) return
  const mine = seq
  const search = query
  const scope = searchScope
  loadingMore = true
  moreEl.hidden = false
  try {
    const result = await request({ skip: commits.length, limit: PAGE }, search, scope)
    if (mine !== seq) return
    await apply(result, true, search, scope, mine)
  } catch (error) {
    if (mine === seq) showError(error)
  } finally {
    loadingMore = false
    moreEl.hidden = !hasMore
  }
}

/** Shows the answer to request `mine`, made for the search `search` and `scope`. */
async function apply(result: GraphLoad, append: boolean, search: string, scope: SearchScope, mine: number): Promise<void> {
  pickedRepo = result.ok && result.resolvedBy.startsWith('pinned')
  if (!result.ok) {
    resetSearch()
    repo = null
    commits = []
    stashes = []
    hasMore = false
    detailsCache.clear()
    select(null)
    renderList()
    setStatus(null)
    if (result.reason === 'ambiguous') showPicker(result.message, result.candidates)
    else showMessage(result.reason === 'no-workspace' ? 'No workspace' : 'No repository', result.message)
    return
  }
  if (result.resolvedBy.startsWith('pinned')) await pin(result.repo.path) // new terminals inherit it
  if (mine !== seq) return
  const switched = repo?.path !== result.repo.path
  // A search belongs to the repository it was typed for.
  if (switched && repo && (query || shownQuery)) {
    resetSearch()
    commits = []
    void refresh()
    return
  }
  const newSearch = search !== shownQuery || (Boolean(search) && scope !== shownScope)
  if (search && !shownQuery) graphBefore = { commits, stashes, hasMore, scrollTop: listEl.scrollTop }
  const shown = new Set(switched ? [] : commits.map((c) => c.hash))
  repo = result.repo
  commits = append ? commits.concat(result.commits) : result.commits
  stashes = result.stashes ?? []
  hasMore = result.hasMore
  shownQuery = search
  shownScope = scope
  if (newSearch) collapsedGroups.clear()
  if (!search) graphBefore = null
  if (switched) {
    status = null // the other repo's: no uncommitted-changes row until this one's status arrives
    detailsCache.clear()
    select(null)
    listEl.scrollTop = 0
  }
  hideMessage()
  renderHeader()
  renderList()
  if (newSearch) {
    listEl.scrollTop = 0
    void loadDetails(selected) // its highlights follow the search
  }
  if (!append) {
    moreEl.hidden = true
    if (!search) animateArrivals(shown)
    void loadStatus()
  }
  // A short page may not fill the list; keep loading until it scrolls.
  queueMicrotask(maybeLoadMore)
}

// ---- Status: branch, upstream, uncommitted changes, a stopped merge --------------------------

let status: RepoStatus | null = null
let statusSeq = 0
const toolbar = createToolbar()
refreshEl.closest('header')?.after(toolbar.node)
// The repository name in the header is a button: it points the graph at another workspace's repository.
const switchRepoEl = $<HTMLButtonElement>('switch-repo')

const sameRepoPath = (a: string, b: string) => a.replace(/\\/g, '/').toLowerCase() === b.replace(/\\/g, '/').toLowerCase()

/** The menu of local workspaces; a pick stays until "Follow the focused workspace". */
async function openRepoMenu(): Promise<void> {
  let repos: Candidate[]
  try {
    repos = (await orca.plugin.request('repo.list', {})).repos
  } catch (error) {
    showError(error)
    return
  }
  const box = switchRepoEl.getBoundingClientRect()
  const entries: MenuEntry[] = [{ heading: repos.length ? 'Show the repository of' : 'No local workspaces' }]
  for (const candidate of repos) {
    const current = repo !== null && sameRepoPath(candidate.path, repo.path)
    entries.push({
      label: candidate.name,
      hint: current ? 'shown' : (candidate.branch ?? undefined),
      disabled: current,
      run: async () => {
        sessionPick = candidate.path
        await pin(candidate.path)
        void refresh()
      }
    })
  }
  entries.push('separator', {
    label: 'Follow the focused workspace',
    disabled: pickedRepo ? false : 'Already following it',
    run: () => void unpin()
  })
  openMenu(entries, { x: box.left, y: box.bottom + 4 }, { returnFocus: switchRepoEl })
}

function setStatus(next: RepoStatus | null): void {
  const before = wipLabel()
  status = next
  toolbar.render(status)
  renderBanner(bannerEl, status)
  if (wipLabel() !== before) renderList()
  if (selected === WORKTREE && rowOf(WORKTREE)) void loadDetails(WORKTREE)
}

// ---- Uncommitted changes: a row above the commits, linked to HEAD ----------------------------

/** The uncommitted-changes row's id; never a hex hash, so no git command ever gets it. */
const WORKTREE = 'worktree'

/** Files with uncommitted changes (staged, unstaged, untracked, conflicted); 0 when clean. */
function wipCount(): number {
  if (!status?.head) return 0
  return status.staged + status.unstaged + status.untracked + status.conflicts
}

/** The row's subject, empty without a row; a change means the list has to be redrawn. */
function wipLabel(): string {
  const count = wipCount()
  return count > 0 && commits.length > 0 && !shownQuery ? `Uncommitted changes (${count})` : ''
}

function wipCommit(): Commit | null {
  const label = wipLabel()
  if (!label || !status?.head) return null
  return { hash: WORKTREE, shortHash: '*', parents: [status.head], author: '', authoredAt: 0, subject: label, refs: [] }
}

/** Reads status for the shown repo; the newest answer wins. */
async function loadStatus(): Promise<RepoStatus | null> {
  const mine = ++statusSeq
  const path = repo?.path
  if (!path) {
    setStatus(null)
    return null
  }
  try {
    const result: StatusLoad = await orca.plugin.request('repo.status', { path })
    if (mine !== statusSeq || repo?.path !== path) return status
    setStatus(result.ok ? result.status : null)
  } catch {
    if (mine === statusSeq) setStatus(null)
  }
  return status
}

initActions({
  repoPath: () => repo?.path ?? null,
  status: () => status,
  loadStatus,
  refresh
})

/**
 * A fresh list (first load, another repo) slides in row by row from the top; on a refresh,
 * only commits that were not shown before light up briefly.
 */
function animateArrivals(shown: Set<string>): void {
  if (!moving()) return
  const nodes = [...rowsEl.querySelectorAll<HTMLElement>('.row')]
  if (shown.size === 0) {
    nodes.slice(0, 40).forEach((row, i) => {
      row.style.animationDelay = `${i * 12}ms`
      row.classList.add('enter')
    })
    return
  }
  for (const row of nodes) {
    const hash = row.dataset.hash ?? ''
    if (hash !== WORKTREE && !shown.has(hash)) row.classList.add('fresh')
  }
}

function setLoading(on: boolean): void {
  loading = on
  refreshEl.disabled = on
  document.body.classList.toggle('loading', on)
}

// ---- Messages ------------------------------------------------------------------------------

function hideMessage(): void {
  messageEl.hidden = true
  messageEl.replaceChildren()
}

function showMessage(title: string, text: string, tone: 'neutral' | 'warning' | 'danger' = 'neutral'): void {
  renderHeader()
  messageEl.className = `message ${tone}`
  messageEl.replaceChildren(el('div', 'title', title), el('p', '', text))
  messageEl.hidden = false
}

function showError(error: unknown): void {
  const e = error as { code?: string; message?: string }
  showMessage('The worker did not answer', `${e.code ?? 'error'}: ${e.message ?? String(error)}`, 'danger')
}

function showPicker(text: string, candidates: Candidate[]): void {
  showMessage('Which repository is this workspace?', `${text} Pick it once; Finline remembers.`, 'warning')
  for (const candidate of candidates) {
    const button = el('button', '', candidate.name)
    button.type = 'button'
    button.append(el('small', '', candidate.path))
    button.addEventListener('click', async () => {
      sessionPick = candidate.path
      await pin(candidate.path)
      void refresh()
    })
    messageEl.append(button)
  }
}

// ---- Rendering -----------------------------------------------------------------------------

const laneColor = (i: number) => `var(--lane-${i % LANE_COLORS})`

/** The first tag on a detached HEAD's commit, when that commit is loaded. */
function detachedTag(): string | undefined {
  const head = (graphBefore?.commits ?? commits).find((c) => c.refs.some((r) => r.kind === 'detached'))
  return head?.refs.find((r) => r.kind === 'tag')?.name
}

function renderHeader(): void {
  repoEl.textContent = repo?.name ?? 'Finline'
  // Shown on a detached HEAD too: the dropdown is the way back to a branch.
  branchEl.hidden = !repo
  branchEl.classList.toggle('detached', Boolean(repo && !repo.branch))
  const tag = repo?.branch ? undefined : detachedTag()
  branchNameEl.textContent = repo?.branch ?? tag ?? 'detached'
  branchEl.setAttribute(
    'aria-label',
    repo?.branch
      ? `Branch ${repo.branch}: switch branch or tag`
      : `HEAD is detached${tag ? ` at tag ${tag}` : ''}: switch branch or tag`
  )
  switchRepoEl.classList.toggle('on', pickedRepo)
  const where = repo ? `${repo.path}\n` : ''
  switchRepoEl.title = `${where}${pickedRepo ? 'Picked: not following the focused workspace. Click to change' : 'Click to show another repository'}`
  renderSearchScope()
}

// ---- Motion --------------------------------------------------------------------------------
// Short, eased and skipped entirely when the system asks for reduced motion.

const EASE = 'cubic-bezier(0.2, 0.8, 0.2, 1)'

/** Animates a height change; with `keep`, the end height holds until the caller cancels. */
function tweenHeight(node: HTMLElement, from: number, to: number, keep = false, duration = 200): Animation | null {
  for (const running of node.getAnimations()) running.cancel()
  if (!moving() || Math.abs(from - to) < 1) return null
  return node.animate(
    [
      { height: `${from}px`, overflow: 'hidden' },
      { height: `${to}px`, overflow: 'hidden' }
    ],
    { duration, easing: EASE, fill: keep ? 'forwards' : 'none' }
  )
}

/** Restarts a one-shot CSS animation class on an element. */
function replay(node: Element, cls: string): void {
  node.classList.remove(cls)
  void (node as HTMLElement).offsetWidth
  node.classList.add(cls)
}

let layout: Layout = layoutGraph([])
let graphWidth = 0
let nodeEls: SVGCircleElement[] = []
let hotRow = -1

/** A stash as a row: its own hash, the commit it was made on as only parent. */
function stashCommit(stash: Stash, withBase: boolean): Commit {
  const name = `stash@{${stash.index}}`
  return {
    hash: stash.hash,
    shortHash: stash.hash.slice(0, 7),
    parents: withBase && stash.base ? [stash.base] : [],
    author: stash.branch ? `on ${stash.branch}` : '',
    authoredAt: stash.createdAt,
    subject: stash.message,
    refs: [{ name, kind: 'stash' }]
  }
}

const stashOf = (hash: string | null | undefined) => (hash ? stashes.find((s) => s.hash === hash) : undefined)

/**
 * The uncommitted-changes row, then the commits, each stash right above the commit it was made
 * on. A stash whose base is not in the graph (unreachable now) goes last, once all is loaded.
 */
function buildRows(wip: Commit | null): Commit[] {
  if (stashes.length === 0) return wip ? [wip, ...commits] : commits
  const loaded = new Set(commits.map((c) => c.hash))
  const above = new Map<string, Commit[]>()
  const adrift: Commit[] = []
  for (const stash of stashes) {
    if (stash.base && loaded.has(stash.base)) {
      const list = above.get(stash.base) ?? []
      list.push(stashCommit(stash, true))
      above.set(stash.base, list)
    } else if (!hasMore) {
      adrift.push(stashCommit(stash, false))
    }
  }
  const list: Commit[] = wip ? [wip] : []
  for (const commit of commits) {
    const mine = above.get(commit.hash)
    if (mine) list.push(...mine)
    list.push(commit)
  }
  return list.concat(adrift)
}

function renderList(): void {
  rowsEl.classList.toggle('searching', shownQuery !== '')
  graphEl.toggleAttribute('hidden', shownQuery !== '')
  renderSearchCount()
  if (shownQuery) {
    renderResults()
    return
  }
  const wip = wipCommit()
  rows = buildRows(wip)
  layout = layoutGraph(rows)
  graphWidth = PAD_X * 2 + Math.max(1, layout.width) * COL_W
  if (rows.length === 0) {
    rowsEl.replaceChildren(repo ? el('div', 'empty', 'No commits yet') : '')
  } else {
    rowsEl.replaceChildren(
      ...rows.map((commit, row) =>
        commit === wip ? renderWipRow(commit, graphWidth) : renderRow(commit, graphWidth, layout.colors[row])
      )
    )
  }
  placeDetails()
}

const GROUP_ORDER: Record<Ref['kind'], number> = { head: 0, detached: 0, branch: 1, remote: 2, tag: 3, stash: 4 }

interface SearchGroup {
  key: string
  ref: Ref | null
  commits: Commit[]
}

/** Groups search results by their source branch, current branch first, then local, then remote. */
function groupResults(list: Commit[]): SearchGroup[] {
  const byKey = new Map<string, SearchGroup>()
  for (const commit of list) {
    const ref = commit.source ?? null
    const key = ref ? `${ref.kind}:${ref.name}` : 'other'
    let group = byKey.get(key)
    if (!group) {
      group = { key, ref, commits: [] }
      byKey.set(key, group)
    }
    group.commits.push(commit)
  }
  return [...byKey.values()].sort(
    (a, b) => (a.ref ? GROUP_ORDER[a.ref.kind] : 9) - (b.ref ? GROUP_ORDER[b.ref.kind] : 9)
  )
}

/** Search results grouped by branch, without the multi-lane SVG graph. */
function renderResults(): void {
  layout = layoutGraph([])
  graphWidth = 0
  if (commits.length === 0) {
    rows = []
    const empty = el('div', 'empty')
    const on = shownScope === 'current' ? ` on ${repo?.branch ?? 'HEAD'}` : ''
    empty.append(el('span', '', `No commits match "${shownQuery}"${on}`))
    if (shownScope === 'current') {
      const widen = el('button', 'empty-action', 'Search all branches')
      widen.type = 'button'
      widen.addEventListener('click', () => setSearchScope('all'))
      empty.append(widen)
    }
    rowsEl.replaceChildren(empty)
    placeDetails()
    drawGraph()
    return
  }
  const groups = groupResults(commits)
  const visible: Commit[] = []
  const nodes = groups.map((group, color) => {
    const collapsed = collapsedGroups.has(group.key)
    const section = el('div', 'search-group')
    const head = el('button', 'search-group-head')
    head.type = 'button'
    head.setAttribute('aria-expanded', String(!collapsed))
    const badgeCls = !group.ref
      ? 'ref'
      : group.ref.kind === 'head' || group.ref.kind === 'detached'
        ? 'ref head'
        : group.ref.kind === 'remote'
          ? 'ref remote-only'
          : 'ref branch'
    const pill = el('span', badgeCls)
    pill.style.color = laneColor(color)
    pill.append(el('span', 'name', group.ref?.name ?? 'Other'))
    head.append(chevron(), pill, el('span', 'search-group-count', String(group.commits.length)))
    head.addEventListener('click', () => {
      if (collapsedGroups.has(group.key)) collapsedGroups.delete(group.key)
      else collapsedGroups.add(group.key)
      renderResults()
    })
    const body = el('div', 'search-group-rows')
    body.hidden = collapsed
    for (const commit of group.commits) {
      body.append(renderRow(commit, 0, color))
      if (!collapsed) visible.push(commit)
    }
    section.append(head, body)
    return section
  })
  rows = visible
  rowsEl.replaceChildren(...nodes)
  placeDetails()
  drawGraph()
}

/**
 * Draws lanes and nodes. Rows below the expanded commit move down by the details' height, and
 * the lanes run straight through it.
 */
function drawGraph(): void {
  if (shownQuery) {
    nodeEls = []
    graphEl.replaceChildren()
    return
  }
  // Follow where the details actually are, not the selection: they stay put while closing.
  const anchor = detailsEl.hidden ? undefined : (detailsEl.previousElementSibling as HTMLElement | null)?.dataset.hash
  const open = anchor ? rows.findIndex((c) => c.hash === anchor) : -1
  const extra = open >= 0 ? detailsEl.offsetHeight : 0
  const x = (col: number) => PAD_X + col * COL_W + COL_W / 2
  const y = (row: number) => row * ROW_H + ROW_H / 2 + (open >= 0 && row > open ? extra : 0)

  graphEl.setAttribute('width', String(graphWidth))
  graphEl.setAttribute('height', String(rows.length * ROW_H + extra + (hasMore ? ROW_H : 0)))
  // Rows that are not commits of the history hang from it on a dashed line.
  const aside = rows.map((c) => c.hash === WORKTREE || c.refs[0]?.kind === 'stash')
  const paths = layout.edges.map((edge) => {
    const path = svg('path', { d: edgePath(edge, x, y, ROW_H), stroke: laneColor(edge.color) })
    if (aside[edge.fromRow]) path.classList.add('wip')
    return path
  })
  nodeEls = rows.map((commit, row) => {
    const isHead = commit.refs.some((r) => r.kind === 'head' || r.kind === 'detached')
    const node = svg('circle', {
      cx: x(layout.cols[row]),
      cy: y(row),
      r: isHead ? NODE_R + 1 : NODE_R,
      fill: laneColor(layout.colors[row]),
      stroke: laneColor(layout.colors[row])
    })
    node.classList.toggle('head', isHead)
    node.classList.toggle('wip', commit.hash === WORKTREE)
    node.classList.toggle('stash', aside[row] && commit.hash !== WORKTREE)
    node.classList.toggle('hot', row === hotRow)
    node.classList.toggle('picked', commit.hash === selected)
    return node
  })
  graphEl.replaceChildren(...paths, ...nodeEls)
}

/** Grows the node of the row under the pointer. */
function setHotRow(row: number): void {
  if (row === hotRow) return
  nodeEls[hotRow]?.classList.remove('hot')
  hotRow = row
  nodeEls[hotRow]?.classList.add('hot')
}

function renderRow(commit: Commit, indent: number, color: number): HTMLElement {
  const isHead = commit.refs.some((r) => r.kind === 'head' || r.kind === 'detached')
  const isStash = commit.refs[0]?.kind === 'stash'
  const row = el('div', isHead ? 'row head' : isStash ? 'row stash' : 'row')
  if (indent) row.style.paddingLeft = `${indent}px`
  row.dataset.hash = commit.hash
  row.setAttribute('role', 'option')
  row.setAttribute('aria-selected', String(commit.hash === selected))
  row.title = `${isStash ? commit.refs[0].name : commit.shortHash} · ${commit.author} · ${new Date(commit.authoredAt).toLocaleString()}\n${commit.subject}${isStash ? '\nStashed changes: right-click to apply, pop or drop' : ''}`
  row.append(...renderRefs(commit.refs, color))
  const subject = el('span', 'subject')
  subject.append(...highlight(commit.subject, shownQuery))
  let text: HTMLElement = subject
  if (commit.bodyMatch) {
    const body = el('span', 'body-match')
    body.append(...highlight(commit.bodyMatch, shownQuery))
    text = el('span', 'result-text')
    text.append(subject, body)
  }
  row.append(
    text,
    el('span', 'author', commit.author),
    el('span', 'date', shortAge(commit.authoredAt)),
    el('span', 'hash', commit.shortHash)
  )
  return row
}

/** The uncommitted-changes row: no author, date or hash, just what changed. */
function renderWipRow(commit: Commit, indent: number): HTMLElement {
  const row = el('div', 'row wip')
  row.style.paddingLeft = `${indent}px`
  row.dataset.hash = commit.hash
  row.setAttribute('role', 'option')
  row.setAttribute('aria-selected', String(commit.hash === selected))
  const parts: string[] = []
  if (status?.staged) parts.push(`${status.staged} staged`)
  if (status?.unstaged) parts.push(`${status.unstaged} unstaged`)
  if (status?.untracked) parts.push(`${status.untracked} untracked`)
  if (status?.conflicts) parts.push(`${status.conflicts} conflicted`)
  row.title = `${commit.subject}\n${parts.join(', ')}`
  row.append(el('span', 'subject', commit.subject), el('span', 'author', parts.join(' · ')))
  return row
}

/** What a badge stands for, so right-clicking it opens that ref's menu. */
const badgeRefs = new WeakMap<Element, { ref: Ref; remotes: string[] }>()

/** Local branches absorb their same-named remote copies on the same commit: `main · origin`. */
function renderRefs(refs: Ref[], color: number): HTMLElement[] {
  const remotes = refs.filter((r) => r.kind === 'remote')
  const absorbed = new Set<Ref>()
  const badges: HTMLElement[] = []
  const badge = (ref: Ref, cls: string, label: string, remoteNames: string[] = []) => {
    const node = el('span', `ref ${cls}`)
    badgeRefs.set(node, { ref, remotes: remoteNames })
    node.style.color = laneColor(color)
    node.title = [ref.name, ...remoteNames.map((r) => `${r}/${ref.name}`)].join(', ')
    node.append(el('span', 'name', label))
    for (const remote of remoteNames) node.append(el('span', 'remote', remote))
    badges.push(node)
  }
  for (const ref of refs) {
    if (ref.kind === 'head' || ref.kind === 'branch') {
      const twins = remotes.filter((r) => r.name.endsWith(`/${ref.name}`))
      twins.forEach((t) => absorbed.add(t))
      badge(ref, ref.kind, ref.name, twins.map((t) => t.name.slice(0, -ref.name.length - 1)))
    } else if (ref.kind === 'detached') {
      badge(ref, 'head', 'HEAD')
    }
  }
  for (const ref of remotes) if (!absorbed.has(ref)) badge(ref, 'remote-only', ref.name)
  for (const ref of refs) if (ref.kind === 'tag') badge(ref, 'tag', ref.name)
  for (const ref of refs) if (ref.kind === 'stash') badge(ref, 'stash', ref.name)
  return badges
}

function shortAge(at: number): string {
  const s = Math.max(0, (Date.now() - at) / 1000)
  if (s < 60) return 'now'
  if (s < 3600) return `${Math.floor(s / 60)}m`
  if (s < 86400) return `${Math.floor(s / 3600)}h`
  if (s < 86400 * 30) return `${Math.floor(s / 86400)}d`
  if (s < 86400 * 365) return `${Math.floor(s / (86400 * 30))}mo`
  return `${Math.floor(s / (86400 * 365))}y`
}

// ---- Interaction ---------------------------------------------------------------------------

const rowOf = (hash: string) => rowsEl.querySelector<HTMLElement>(`.row[data-hash="${hash}"]`)

/** Selects a commit (null closes the details); its details open in a row under it. */
function select(hash: string | null): void {
  const changed = hash !== selected
  selected = hash
  for (const row of rowsEl.querySelectorAll<HTMLElement>('.row')) {
    row.setAttribute('aria-selected', String(row.dataset.hash === hash))
  }
  nodeEls.forEach((node, i) => node.classList.toggle('picked', rows[i]?.hash === hash))
  if (!changed) return
  placeDetails()
  void loadDetails(selected)
}

/**
 * Selects a commit and scrolls its row into view when it is loaded. `jump` (a parent link)
 * scrolls smoothly and flashes the row so the eye lands on it.
 */
function reveal(hash: string, jump = false): void {
  select(hash)
  const row = rowOf(hash)
  if (!row) return
  row.scrollIntoView({ block: 'nearest', behavior: jump && moving() ? 'smooth' : 'auto' })
  if (jump && moving()) replay(row, 'flash')
}

/** Set while the details open under a new row, so their first content grows from zero. */
let detailsOpening = false
/** The commit the details pane shows. A refresh re-creates the rows but keeps this content. */
let detailsFor: string | null = null

/** Puts the details right under the selected row, or folds them away; then redraws the lanes. */
function placeDetails(): void {
  const row = selected ? rowOf(selected) : null
  if (selected && !row) selected = null // gone after a refresh (rebased, branch deleted)
  if (row) {
    if (detailsEl.hidden || detailsFor !== selected) {
      detailsFor = selected
      // Collapsed until its first content arrives, then it grows to fit (morphDetails).
      detailsOpening = true
      for (const running of detailsEl.getAnimations()) running.cancel()
      detailsEl.replaceChildren()
      detailsEl.style.height = '0px'
    } else if (detailsEl.getAnimations().length > 0) {
      // Reopened while folding: grow back from where it is instead of finishing the fold.
      const from = detailsEl.offsetHeight
      for (const running of detailsEl.getAnimations()) running.cancel()
      tweenHeight(detailsEl, from, detailsEl.offsetHeight)
    }
    detailsEl.style.marginLeft = `${graphWidth}px`
    row.after(detailsEl)
    detailsEl.hidden = false
  } else if (!detailsEl.hidden && detailsEl.isConnected && moving()) {
    const closing = tweenHeight(detailsEl, detailsEl.offsetHeight, 0, true, 160)
    if (closing) closing.onfinish = () => hideDetails()
    else hideDetails()
    return
  } else {
    hideDetails()
    return
  }
  drawGraph()
}

function hideDetails(): void {
  for (const running of detailsEl.getAnimations()) running.cancel()
  detailsOpening = false
  detailsFor = null
  detailsEl.style.height = ''
  detailsEl.hidden = true
  detailsEl.replaceChildren()
  drawGraph()
}

/** Renders new details content and animates the height from what was shown to what is. */
function morphDetails(render: () => void): void {
  const from = detailsOpening ? 0 : detailsEl.offsetHeight
  detailsOpening = false
  detailsEl.style.height = ''
  render()
  tweenHeight(detailsEl, from, detailsEl.offsetHeight)
}

// ---- Commit details ------------------------------------------------------------------------
// A commit's details never change, so they are cached per hash until the repo switches.

const detailsCache = new Map<string, CommitDetails>()
let detailsSeq = 0

async function loadDetails(hash: string | null): Promise<void> {
  const mine = ++detailsSeq
  if (!hash || !repo) return
  if (hash === WORKTREE) return loadWorktree(mine, repo.path)
  const cached = detailsCache.get(hash)
  if (cached) {
    renderDetails(cached)
    return
  }
  // Most answers come back within a few frames: only say "Loading…" when one does not.
  const slow = setTimeout(() => {
    if (mine === detailsSeq) renderDetailsMessage('pending', 'Loading…')
  }, 150)
  try {
    const untracked = stashOf(hash)?.untracked
    const result: DetailsLoad = await orca.plugin.request('commit.details', { path: repo.path, hash, ...(untracked ? { untracked } : {}) })
    clearTimeout(slow)
    if (mine !== detailsSeq) return
    if (!result.ok) {
      renderDetailsMessage('error', result.message)
      return
    }
    detailsCache.set(hash, result.details)
    renderDetails(result.details)
  } catch (error) {
    clearTimeout(slow)
    if (mine !== detailsSeq) return
    const e = error as { code?: string; message?: string }
    renderDetailsMessage('error', `${e.code ?? 'error'}: ${e.message ?? String(error)}`)
  }
}

/** Uncommitted changes move with every save: never cached, re-read on each status change. */
async function loadWorktree(mine: number, path: string): Promise<void> {
  const slow = setTimeout(() => {
    if (mine === detailsSeq && detailsEl.childElementCount === 0) renderDetailsMessage('pending', 'Loading…')
  }, 150)
  try {
    const result: WorktreeLoad = await orca.plugin.request('worktree.changes', { path })
    clearTimeout(slow)
    if (mine !== detailsSeq || selected !== WORKTREE) return
    if (result.ok) renderWorktree(result.changes)
    else renderDetailsMessage('error', result.message)
  } catch (error) {
    clearTimeout(slow)
    if (mine !== detailsSeq) return
    const e = error as { code?: string; message?: string }
    renderDetailsMessage('error', `${e.code ?? 'error'}: ${e.message ?? String(error)}`)
  }
}

function renderWorktree(changes: WorktreeChanges): void {
  const info = el('div', 'details-info')
  const meta = el('dl', 'details-meta')
  const field = (label: string, value: Node) => {
    const dd = el('dd', '')
    dd.append(value)
    meta.append(el('dt', '', `${label}:`), dd)
  }
  field('Compared to', parentLink(changes.head))
  if (status) {
    field('Staged', el('span', '', String(status.staged)))
    field('Unstaged', el('span', '', String(status.unstaged)))
    field('Untracked', el('span', '', String(status.untracked)))
    if (status.conflicts > 0) field('Conflicts', el('span', '', String(status.conflicts)))
  }
  info.append(meta)
  const grid = el('div', 'details-grid')
  grid.append(info, renderFiles(changes.files, changes.filesTruncated))
  morphDetails(() => detailsEl.replaceChildren(detailsControls(), grid))
}

/** Top-right of the details: "Show in graph" (while searching), actions (⋯) and close. */
function detailsControls(): HTMLElement {
  const controls = el('div', 'details-controls')
  if (shownQuery && selected && selected !== WORKTREE && !stashOf(selected)) {
    const hash = selected
    const locate = el('button', 'icon details-locate')
    locate.type = 'button'
    locate.title = 'Show in graph'
    locate.setAttribute('aria-label', 'Show in graph')
    locate.append(icon('M8 2.5v2M8 11.5v2M2.5 8h2M11.5 8h2M8 5a3 3 0 1 1 0 6a3 3 0 0 1 0-6z'))
    locate.addEventListener('click', () => void showInGraph(hash))
    controls.append(locate)
  }
  const more = el('button', 'icon details-more')
  more.type = 'button'
  more.title = 'Actions (right-click a row or badge, or Shift+F10)'
  more.setAttribute('aria-label', 'Actions')
  more.setAttribute('aria-haspopup', 'menu')
  more.append(icon(ICONS.more))
  more.addEventListener('click', () => openSelectedMenu(more))
  const close = el('button', 'icon details-close')
  close.type = 'button'
  close.title = 'Close (Esc)'
  close.setAttribute('aria-label', 'Close commit details')
  close.append(icon(ICONS.close))
  close.addEventListener('click', () => {
    select(null)
    listEl.focus()
  })
  controls.append(more, close)
  return controls
}

function renderDetailsMessage(tone: 'pending' | 'error', text: string): void {
  morphDetails(() => detailsEl.replaceChildren(detailsControls(), el('p', tone, text)))
}

/** Two columns when there is room (commit info | changed files), stacked in the sidebar. */
function renderDetails(d: CommitDetails): void {
  const info = el('div', 'details-info')
  const meta = el('dl', 'details-meta')
  const field = (label: string, ...value: Node[]) => {
    const dd = el('dd', '')
    dd.append(...value)
    meta.append(el('dt', '', `${label}:`), dd)
  }
  const stash = stashOf(d.hash)
  if (stash) {
    // A stash is a merge of helper commits; what matters is where it was made and when.
    field('Stash', el('span', 'mono', `stash@{${stash.index}}`))
    if (stash.base) field('Made on', parentLink(stash.base))
    if (stash.branch) field('Branch', el('span', '', stash.branch))
    field('Date', el('span', '', fullDate(stash.createdAt)))
    info.append(meta, el('pre', 'details-message', stash.message))
  } else {
    field('Commit', el('span', 'mono', d.hash))
    if (d.parents.length > 0) field(d.parents.length > 1 ? 'Parents' : 'Parent', ...d.parents.map(parentLink))
    field('Author', ...person(d.author, d.authorEmail))
    field('Author Date', el('span', '', fullDate(d.authoredAt)))
    field('Committer', ...person(d.committer, d.committerEmail))
    field('Committer Date', el('span', '', fullDate(d.committedAt)))
    const message = el('pre', 'details-message')
    message.append(...highlight(d.message, shownQuery))
    info.append(meta, message)
  }

  const grid = el('div', 'details-grid')
  const mergeBase = !stash && d.parents.length > 1 && d.comparedTo ? d.comparedTo : undefined
  grid.append(info, renderFiles(d.files, d.filesTruncated, mergeBase))
  morphDetails(() => detailsEl.replaceChildren(detailsControls(), grid))
}

function person(name: string, email: string): Node[] {
  return email ? [el('span', '', name), el('span', 'email', ` <${email}>`)] : [el('span', '', name)]
}

/** e.g. "Wed Nov 04 2026 09:47:31 GMT+0100 (Central European Standard Time)" */
const fullDate = (at: number) => new Date(at).toString()

function parentLink(hash: string): HTMLElement {
  const link = el('button', 'parent mono', hash)
  link.type = 'button'
  const missing = shownQuery ? 'Not among the search results' : 'Not loaded yet: scroll down to load it'
  link.title = rows.some((c) => c.hash === hash) ? 'Show this commit' : missing
  link.addEventListener('click', () => reveal(hash, true))
  return link
}

// ---- Changed files as a folder tree ----------------------------------------------------------

interface Folder {
  name: string
  folders: Map<string, Folder>
  files: FileChange[]
}

function buildTree(files: FileChange[]): Folder {
  const root: Folder = { name: '', folders: new Map(), files: [] }
  for (const file of files) {
    let folder = root
    for (const part of file.path.split('/').slice(0, -1)) {
      let next = folder.folders.get(part)
      if (!next) {
        next = { name: part, folders: new Map(), files: [] }
        folder.folders.set(part, next)
      }
      folder = next
    }
    folder.files.push(file)
  }
  return root
}

/** A folder whose only content is one folder merges into it: `apps / web / src`. */
function compact(folder: Folder): { label: string; folder: Folder } {
  const names = [folder.name]
  while (folder.files.length === 0 && folder.folders.size === 1) {
    folder = folder.folders.values().next().value as Folder
    names.push(folder.name)
  }
  return { label: names.join(' / '), folder }
}

const STATUS_NAMES: Record<FileChange['status'], string> = {
  A: 'Added',
  M: 'Modified',
  D: 'Deleted',
  R: 'Renamed',
  C: 'Copied',
  T: 'Type changed',
  U: 'Unmerged',
  X: 'Changed'
}

const byName = (a: string, b: string) => a.localeCompare(b, undefined, { sensitivity: 'base' })
const baseName = (path: string) => path.slice(path.lastIndexOf('/') + 1)

/** Folders first, then files, each by name; every folder folds on click. */
function renderFolderContents(folder: Folder): HTMLElement {
  const list = el('ul', 'tree')
  for (const child of [...folder.folders.values()].sort((a, b) => byName(a.name, b.name))) {
    const { label, folder: shown } = compact(child)
    const item = el('li', '')
    const toggle = el('button', 'tree-row folder')
    toggle.type = 'button'
    toggle.setAttribute('aria-expanded', 'true')
    toggle.append(chevron(), treeIcon('folder'), el('span', 'name', label))
    const contents = renderFolderContents(shown)
    toggle.addEventListener('click', () => {
      const open = toggle.getAttribute('aria-expanded') !== 'true'
      toggle.setAttribute('aria-expanded', String(open))
      if (open) {
        contents.hidden = false
        tweenHeight(contents, 0, contents.offsetHeight, false, 160)
      } else {
        const folding = tweenHeight(contents, contents.offsetHeight, 0, true, 140)
        const done = () => {
          for (const running of contents.getAnimations()) running.cancel()
          contents.hidden = toggle.getAttribute('aria-expanded') !== 'true'
        }
        if (folding) folding.onfinish = done
        else done()
      }
    })
    item.append(toggle, contents)
    list.append(item)
  }
  for (const file of [...folder.files].sort((a, b) => byName(baseName(a.path), baseName(b.path)))) {
    list.append(renderFile(file))
  }
  return list
}

function renderFile(file: FileChange): HTMLElement {
  const item = el('li', `tree-row file s-${file.status}${file.untracked ? ' untracked' : ''}`)
  const what = file.untracked ? 'Untracked' : STATUS_NAMES[file.status]
  item.title = `${what}: ${file.from ? `${file.from} → ${file.path}` : file.path}`
  item.append(treeIcon('file'), el('span', 'name', baseName(file.path)))
  if (file.from) item.append(el('span', 'from', `← ${file.from}`))
  if (file.added !== null) {
    const stat = el('span', 'stat')
    stat.append('(', el('span', 'plus', `+${file.added}`), ' | ', el('span', 'minus', `-${file.deleted}`), ')')
    item.append(stat)
  } else {
    item.append(el('span', 'stat', 'binary'))
  }
  return item
}

function chevron(): SVGSVGElement {
  const node = svg('svg', { viewBox: '0 0 16 16', class: 'chevron', 'aria-hidden': 'true' })
  node.append(svg('path', { d: 'M6 4l4 4-4 4' }))
  return node
}

function treeIcon(kind: 'folder' | 'file'): SVGSVGElement {
  const node = svg('svg', { viewBox: '0 0 16 16', class: `tree-icon ${kind}`, 'aria-hidden': 'true' })
  node.append(svg('path', { d: kind === 'folder' ? 'M1.5 3.5h5l1.5 1.5h6.5v8h-13z' : 'M3.5 1.5h6l3 3v10h-9z' }))
  return node
}

/** `mergeBase` labels a merge's list with the first parent it is compared with. */
function renderFiles(files: FileChange[], truncated: boolean, mergeBase?: string): HTMLElement {
  const section = el('div', 'details-files')
  const added = files.reduce((sum, f) => sum + (f.added ?? 0), 0)
  const deleted = files.reduce((sum, f) => sum + (f.deleted ?? 0), 0)
  const head = el('div', 'files-head')
  const count = `${files.length}${truncated ? '+' : ''} ${files.length === 1 ? 'file' : 'files'}`
  head.append(el('span', '', count), el('span', 'plus', `+${added}`), el('span', 'minus', `-${deleted}`))
  if (mergeBase) {
    const against = el('span', 'against', `vs ${mergeBase.slice(0, 7)}`)
    against.title = 'A merge is compared with its first parent'
    head.append(against)
  }
  section.append(head)
  if (files.length === 0) {
    section.append(el('p', 'pending', 'No file changes.'))
    return section
  }
  section.append(renderFolderContents(buildTree(files)))
  if (truncated) section.append(el('p', 'pending', `Only the first ${files.length} files are listed.`))
  return section
}

// The details change height as they load, wrap or fold folders: keep the lanes in step.
new ResizeObserver(() => {
  if (!detailsEl.hidden) drawGraph()
}).observe(detailsEl)

function maybeLoadMore(): void {
  if (listEl.scrollTop + listEl.clientHeight >= listEl.scrollHeight - ROW_H * 10) void loadMore()
}

rowsEl.addEventListener('click', (event) => {
  const row = (event.target as Element).closest<HTMLElement>('.row')
  // Clicking the open commit again folds its details.
  if (row?.dataset.hash) select(row.dataset.hash === selected ? null : row.dataset.hash)
})

// Right-click: a badge opens its ref's menu, anywhere else on a row the commit's. It leaves the
// selection and the details as they are; the row is only outlined while its menu is open.
rowsEl.addEventListener('contextmenu', (event) => {
  const target = event.target as Element
  const row = target.closest<HTMLElement>('.row')
  const hash = row?.dataset.hash
  const commit = commits.find((c) => c.hash === hash)
  const stash = stashOf(hash)
  if (!row || !(commit || stash || hash === WORKTREE)) return
  event.preventDefault()
  const at = { x: event.clientX, y: event.clientY }
  const options = { returnFocus: listEl, onClose: () => row.classList.remove('menu-target') }
  row.classList.add('menu-target')
  const badge = target.closest('.ref')
  const info = badge ? badgeRefs.get(badge) : undefined
  if (stash) stashMenu(stash, at, options)
  else if (!commit) worktreeMenu(at, options)
  else if (info) refMenu(info.ref, info.remotes, commit, at, options)
  else commitMenu(commit, at, options)
})

/** The selected commit's menu, opened from the keyboard or the details' ⋯ button. */
function openSelectedMenu(anchor?: Element): void {
  const commit = commits.find((c) => c.hash === selected)
  const stash = stashOf(selected)
  const row = selected ? rowOf(selected) : null
  if (!row) return
  const box = (anchor ?? row).getBoundingClientRect()
  const at = { x: anchor ? box.right - 4 : box.left + graphWidth, y: box.bottom }
  if (stash) stashMenu(stash, at, { returnFocus: listEl })
  else if (commit) commitMenu(commit, at, { returnFocus: listEl })
  else if (selected === WORKTREE) worktreeMenu(at, { returnFocus: listEl })
}

listEl.addEventListener('keydown', (event) => {
  if (event.key === 'ContextMenu' || (event.key === 'F10' && event.shiftKey)) {
    event.preventDefault()
    openSelectedMenu()
  }
})

rowsEl.addEventListener('mouseover', (event) => {
  const row = (event.target as Element).closest<HTMLElement>('.row')
  setHotRow(row ? rows.findIndex((c) => c.hash === row.dataset.hash) : -1)
})
rowsEl.addEventListener('mouseleave', () => setHotRow(-1))

listEl.addEventListener('keydown', (event) => {
  if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return
  const index = rows.findIndex((c) => c.hash === selected)
  if (event.key === 'ArrowUp' && shownQuery && index <= 0) {
    event.preventDefault()
    searchInputEl.focus()
    searchInputEl.select()
    return
  }
  event.preventDefault()
  const next = Math.min(rows.length - 1, Math.max(0, index + (event.key === 'ArrowDown' ? 1 : -1)))
  if (!rows[next]) return
  reveal(rows[next].hash)
})

// ---- Search --------------------------------------------------------------------------------

const SEARCH_DELAY_MS = 250
let searchTimer: ReturnType<typeof setTimeout> | null = null

function cancelSearchTimer(): void {
  if (searchTimer) clearTimeout(searchTimer)
  searchTimer = null
}

function showSearchBar(open: boolean): void {
  searchBarEl.hidden = !open
  searchToggleEl.classList.toggle('on', open)
  searchToggleEl.setAttribute('aria-pressed', String(open))
}

function openSearch(): void {
  // A dialog is modal: the field would take focus behind it.
  if (!repo || document.querySelector('.dialog-backdrop')) return
  showSearchBar(true)
  searchInputEl.focus()
  searchInputEl.select()
}

/** Closes the field and forgets the search, leaving the list to the caller. */
function resetSearch(): void {
  cancelSearchTimer()
  query = ''
  shownQuery = ''
  searchScope = 'all'
  shownScope = 'all'
  collapsedGroups.clear()
  graphBefore = null
  searchInputEl.value = ''
  searchCountEl.textContent = ''
  renderSearchScope()
  showSearchBar(false)
}

function renderSearchScope(): void {
  const current = searchScope === 'current'
  searchScopeEl.textContent = current ? (repo?.branch ?? 'HEAD') : 'All'
  searchScopeEl.classList.toggle('on', current)
  searchScopeEl.setAttribute('aria-pressed', String(current))
}

function setSearchScope(next: SearchScope): void {
  if (next === searchScope) return
  searchScope = next
  renderSearchScope()
  if (query) {
    cancelSearchTimer()
    renderSearchCount()
    void refresh()
  }
}

/** Closes search and jumps to `hash` in the full commit graph, loading extra pages if needed. */
async function showInGraph(hash: string): Promise<void> {
  const before = graphBefore
  cancelSearchTimer()
  query = ''
  shownQuery = ''
  searchScope = 'all'
  shownScope = 'all'
  collapsedGroups.clear()
  graphBefore = null
  searchInputEl.value = ''
  searchCountEl.textContent = ''
  renderSearchScope()
  showSearchBar(false)
  if (before) {
    ;({ commits, stashes, hasMore } = before)
    moreEl.hidden = true
    renderList()
  } else {
    await refresh()
  }
  const MAX_JUMP_PAGES = 5
  for (let i = 0; i < MAX_JUMP_PAGES && !rows.some((c) => c.hash === hash) && hasMore; i++) {
    await loadMore()
  }
  listEl.focus()
  if (rows.some((c) => c.hash === hash)) reveal(hash, true)
}

/** Takes a new search from the field; an empty one brings the graph back at once. */
function setQuery(next: string): void {
  if (next === query) return
  query = next
  seq++ // answers to the previous search are stale now
  cancelSearchTimer()
  renderSearchCount()
  if (query) {
    searchTimer = setTimeout(() => void refresh(), SEARCH_DELAY_MS)
    return
  }
  const before = graphBefore
  if (before) {
    ;({ commits, stashes, hasMore } = before)
    shownQuery = ''
    shownScope = 'all'
    collapsedGroups.clear()
    graphBefore = null
    moreEl.hidden = true
    renderList()
    listEl.scrollTop = before.scrollTop
    void loadDetails(selected)
  }
  hideMessage()
  void refresh()
}

function closeSearch(): void {
  setQuery('')
  resetSearch()
  listEl.focus()
}

function renderSearchCount(): void {
  const count = commits.length
  const pending = query !== shownQuery || searchScope !== shownScope
  searchCountEl.textContent = !query
    ? ''
    : pending
      ? 'Searching…'
      : count === 0
        ? 'No matches'
        : `${count}${hasMore ? '+' : ''} ${count === 1 && !hasMore ? 'match' : 'matches'}`
}

const readSearchInput = () => (searchTerms(searchInputEl.value).length > 0 ? searchInputEl.value.trim() : '')

searchInputEl.addEventListener('input', () => setQuery(readSearchInput()))
searchInputEl.addEventListener('keydown', (event) => {
  if (event.isComposing) return
  if (event.key === 'Enter') {
    event.preventDefault()
    cancelSearchTimer()
    setQuery(readSearchInput())
    cancelSearchTimer()
    if (query) void refresh()
  } else if (event.key === 'ArrowDown' && query === shownQuery && searchScope === shownScope && shownQuery && rows[0]) {
    event.preventDefault()
    listEl.focus()
    reveal(rows[0].hash)
  }
})
searchScopeEl.addEventListener('click', () => setSearchScope(searchScope === 'all' ? 'current' : 'all'))
tooltip(searchScopeEl, () => {
  const branch = repo?.branch ?? 'HEAD'
  return {
    label:
      searchScope === 'current'
        ? `Searching only ${branch} · click to search all branches`
        : `Searching all branches · click to search only ${branch}`
  }
})
searchToggleEl.addEventListener('click', () => (searchBarEl.hidden ? openSearch() : closeSearch()))
searchCloseEl.addEventListener('click', closeSearch)
// The manifest binds no global key: the person can give the command one in Orca.
const SEARCH_KEY = /Mac/.test(navigator.platform) ? '⌘F' : 'Ctrl+F'
tooltip(searchToggleEl, () => ({ label: `Search commits (${SEARCH_KEY} or / in panel) · bind globally in Orca Shortcuts` }))
orca.plugin.on('search.open', () => openSearch())

document.addEventListener('keydown', (event) => {
  // A menu or dialog that handled the key already marked it.
  if (event.defaultPrevented) return
  const key = event.key.toLowerCase()
  if ((event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey && key === 'f') {
    event.preventDefault()
    openSearch()
  } else if (key === '/' && !event.ctrlKey && !event.metaKey && !event.altKey) {
    const target = event.target as HTMLElement
    if (target.isContentEditable || target.closest('input, textarea, select')) return
    if (document.querySelector('.menu, .dialog-backdrop')) return
    event.preventDefault()
    openSearch()
  } else if (event.key === 'Escape') {
    if (!searchBarEl.hidden) {
      event.preventDefault()
      closeSearch()
    } else if (selected) {
      select(null)
      listEl.focus()
    }
  }
})

listEl.addEventListener('scroll', maybeLoadMore, { passive: true })
refreshEl.addEventListener('click', () => void refresh())
switchRepoEl.addEventListener('click', () => void openRepoMenu())
tooltip(refreshEl, () => ({ label: 'Reload the graph and the status' }))
initBranchSwitcher(branchEl)

orca.plugin.on('repo.changed', () => void refresh())
// A file was saved or deleted: only the uncommitted-changes row (and its open details) moves.
orca.plugin.on('worktree.changed', (payload: { path: string }) => {
  if (payload.path === repo?.path) void loadStatus()
})
// Fires when focus moves to another workspace (its first delivery on subscribe is not relied on).
orca.on('workspace.changed', () => {
  sessionPick = null
  void refresh()
})
void refresh()

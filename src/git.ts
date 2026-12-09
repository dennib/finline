// Thin wrapper over the system `git`, run with execFile (no shell) so paths with spaces and
// Windows drive letters pass through untouched. `gitCommand` decides where git runs: here, or in a
// WSL distribution through `wsl.exe` (see `./wsl`).
import { execFile } from 'node:child_process'
import { access, readFile, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { uncPath, WSL_EXE, withWslEnv, wslGitArgs, wslTarget } from './wsl.ts'
import { excerptOf, hashPrefix, hasAllTerms } from './search.ts'
import { WORKTREE_REV } from './target.ts'
import type {
  Commit,
  CommitDetails,
  DiffTarget,
  FileChange,
  FileDiff,
  FileStatus,
  Operation,
  Ref,
  RefList,
  RepoStatus,
  SearchScope,
  Stash,
  WorktreeChanges
} from './types'

const FIELD = '\x1f'
const RECORD = '\x1e'
// hash, short hash, parents, author, author time (unix s), decorations, subject
const FORMAT = ['%H', '%h', '%P', '%an', '%at', '%D', '%s'].join('%x1f') + '%x1e'

/** A path git printed for `cwd`'s repository, as Node's `fs` on this machine can open it. */
async function fsPath(cwd: string, gitPath: string): Promise<string> {
  const target = await wslTarget(cwd)
  return target ? uncPath(target.distro, gitPath) : gitPath
}

/**
 * The program and arguments that run git with `args` in `cwd`'s repository: through wsl.exe for
 * a repository inside WSL, otherwise the system git.
 */
async function gitCommand(cwd: string, args: string[]): Promise<{ file: string; argv: string[]; via: 'local' | 'wsl' }> {
  const base = ['-c', 'core.quotepath=off', '-c', 'color.ui=false', ...args]
  const target = await wslTarget(cwd)
  if (target) return { file: WSL_EXE, argv: wslGitArgs(target, base), via: 'wsl' }
  return { file: 'git', argv: ['-C', cwd, ...base], via: 'local' }
}

export async function git(cwd: string, args: string[], signal?: AbortSignal): Promise<string> {
  const { file, argv } = await gitCommand(cwd, args)
  return new Promise((resolve, reject) => {
    execFile(
      file,
      argv,
      { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, windowsHide: true, signal },
      (error, stdout, stderr) => {
        if (error) reject(new Error((stderr || error.message).trim()))
        else resolve(stdout)
      }
    )
  })
}

export interface RunResult {
  code: number
  stdout: string
  stderr: string
  timedOut: boolean
}

/**
 * Runs git for an action: never throws for a non-zero exit, keeps stderr (where push, pull and
 * merge report), and stops after `timeoutMs`. Prompts are off, so nothing waits on a person.
 */
export async function runGit(
  cwd: string,
  args: string[],
  opts: { timeoutMs: number; signal?: AbortSignal }
): Promise<RunResult> {
  const command = await gitCommand(cwd, args)
  const { file, argv } = command
  const vars = {
    ...process.env,
    GIT_TERMINAL_PROMPT: '0', // fail instead of asking for a username or password
    GIT_EDITOR: 'true', // accept prepared messages (merge, revert, rebase --continue)
    GIT_SEQUENCE_EDITOR: 'true',
    GIT_MERGE_AUTOEDIT: 'no',
    GCM_INTERACTIVE: 'auto' // Git Credential Manager may still show its own sign-in window
  }
  // wsl.exe hands only the variables listed in WSLENV on to git in the distribution.
  const env = command.via === 'wsl' ? withWslEnv(vars, Object.keys(vars)) : vars
  return new Promise((resolve) => {
    const child = execFile(
      file,
      argv,
      { encoding: 'utf8', maxBuffer: 8 * 1024 * 1024, windowsHide: true, timeout: opts.timeoutMs, signal: opts.signal, env },
      (error, stdout, stderr) => {
        const failure = error as (NodeJS.ErrnoException & { code?: number | string; killed?: boolean }) | null
        resolve({
          code: failure ? (typeof failure.code === 'number' ? failure.code : 1) : 0,
          stdout,
          stderr: stderr || (failure && typeof failure.code !== 'number' ? failure.message : ''),
          timedOut: Boolean(failure?.killed)
        })
      }
    )
    child.stdin?.end() // nothing to read: a prompt that slips through sees end of input
  })
}

/**
 * Parses `git status --porcelain=v2 --branch -z`: branch headers, then one record per path
 * (`1` changed, `2` renamed with an extra path token, `u` unmerged, `?` untracked).
 */
export function parseStatus(
  out: string
): Pick<RepoStatus, 'branch' | 'head' | 'upstream' | 'ahead' | 'behind' | 'staged' | 'unstaged' | 'untracked' | 'conflicts'> {
  const status = { branch: null as string | null, head: null as string | null, upstream: null as string | null, ahead: 0, behind: 0, staged: 0, unstaged: 0, untracked: 0, conflicts: 0 }
  const tokens = out.split('\0')
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i]
    if (token.startsWith('# branch.oid ')) {
      const oid = token.slice(13)
      status.head = oid === '(initial)' ? null : oid
    } else if (token.startsWith('# branch.head ')) {
      const head = token.slice(14)
      status.branch = head === '(detached)' ? null : head
    } else if (token.startsWith('# branch.upstream ')) {
      status.upstream = token.slice(18)
    } else if (token.startsWith('# branch.ab ')) {
      const [ahead, behind] = token.slice(12).split(' ')
      status.ahead = Math.abs(Number(ahead))
      status.behind = Math.abs(Number(behind))
    } else if (token.startsWith('1 ') || token.startsWith('2 ')) {
      const [x, y] = token.slice(2, 4)
      if (x !== '.') status.staged++
      if (y !== '.') status.unstaged++
      if (token.startsWith('2 ')) i++ // the rename's source path is its own token
    } else if (token.startsWith('u ')) {
      status.conflicts++
    } else if (token.startsWith('? ')) {
      status.untracked++
    }
  }
  return status
}

export async function readStatus(cwd: string, signal?: AbortSignal): Promise<RepoStatus> {
  const [out, remotes, { gitDir }] = await Promise.all([
    git(cwd, ['status', '--porcelain=v2', '--branch', '-z', '--untracked-files=normal'], signal),
    remoteNames(cwd),
    gitDirs(cwd)
  ])
  return { ...parseStatus(out), operation: await operationInProgress(gitDir), remotes }
}

/** Which multi-step operation is stopped, from the marker files git leaves in the git dir. */
async function operationInProgress(gitDir: string): Promise<Operation | null> {
  const exists = (name: string) =>
    access(join(gitDir, name)).then(
      () => true,
      () => false
    )
  const [rebaseMerge, rebaseApply, merge, cherryPick, revert] = await Promise.all(
    ['rebase-merge', 'rebase-apply', 'MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD'].map(exists)
  )
  if (rebaseMerge || rebaseApply) return 'rebase'
  if (merge) return 'merge'
  if (cherryPick) return 'cherry-pick'
  if (revert) return 'revert'
  return null
}

/** The version of the git that runs in `cwd` (inside WSL for a repository there). */
export async function gitVersion(cwd = '.'): Promise<string> {
  return (await git(cwd, ['--version'])).trim()
}

export async function remoteNames(cwd: string): Promise<string[]> {
  return (await git(cwd, ['remote'])).split(/\r?\n/).filter(Boolean)
}

const STASH_FORMAT = ['%H', '%P', '%ct', '%gs'].join('%x1f') + '%x1e'

/** Parses `git log -g --format=STASH_FORMAT refs/stash`: one record per stash, newest first. */
export function parseStashList(out: string): Stash[] {
  return out
    .split(RECORD)
    .map((record) => record.replace(/^\r?\n/, ''))
    .filter((record) => record.length > 0)
    .map((record, index) => {
      const [hash, parents, at, ...rest] = record.split(FIELD)
      // A stash is a merge of the commit it was made on, the index then, and (with -u) the
      // untracked files.
      const [base, , untracked] = parents ? parents.split(' ') : []
      const subject = rest.join(FIELD)
      const named = /^On ([^:]+): (.*)$/.exec(subject)
      const wip = /^WIP on ([^:]+):/.exec(subject)
      return {
        index,
        hash,
        base: base ?? null,
        untracked: untracked ?? null,
        message: named ? named[2] : wip ? `WIP on ${wip[1]}` : subject,
        branch: named?.[1] ?? wip?.[1] ?? null,
        createdAt: Number(at) * 1000
      }
    })
}

/** Every stash, newest first; none when the repository has no stash. */
export async function readStashes(cwd: string, max: number, signal?: AbortSignal): Promise<Stash[]> {
  try {
    return parseStashList(await git(cwd, ['log', '-g', `--max-count=${max}`, `--format=${STASH_FORMAT}`, 'refs/stash', '--'], signal))
  } catch {
    return [] // no refs/stash
  }
}

/** The files of a stash's untracked-files commit (a root commit holding only them), each marked to diff in that commit. */
export async function readUntrackedOfStash(cwd: string, rev: string, signal?: AbortSignal): Promise<FileChange[]> {
  const { hash } = await resolveCommit(cwd, rev, signal)
  const diff = await git(cwd, ['diff-tree', '-r', '-z', '--raw', '--numstat', '--no-commit-id', '--root', hash], signal)
  return parseDiffTree(diff).map((file) => ({ ...file, untracked: true, rev: hash }))
}

/** The commit `stash@{index}` names now, or null when there is no such stash. */
export async function stashAt(cwd: string, index: number, signal?: AbortSignal): Promise<string | null> {
  try {
    return (await git(cwd, ['rev-parse', '--verify', '--quiet', `stash@{${index}}`], signal)).trim() || null
  } catch {
    return null
  }
}

const REF_LIST_FORMAT = '%(refname)%00%(worktreepath)'

/** Parses `git for-each-ref --format=%(refname)%00%(worktreepath)` over refs/heads and refs/tags. */
export function parseRefList(out: string, maxTags: number): RefList {
  const list: RefList = { branches: [], tags: [], tagsTruncated: false }
  for (const line of out.split(/\r?\n/)) {
    const [refname, worktree = ''] = line.split('\0')
    if (refname.startsWith('refs/heads/')) {
      list.branches.push({ name: refname.slice('refs/heads/'.length), worktree: worktree || null })
    } else if (refname.startsWith('refs/tags/')) {
      if (list.tags.length < maxTags) list.tags.push(refname.slice('refs/tags/'.length))
      else list.tagsTruncated = true
    }
  }
  return list
}

/** Local branches and tags, most recent first. */
export async function readRefList(cwd: string, maxTags: number, signal?: AbortSignal): Promise<RefList> {
  const list = (format: string) => git(cwd, ['for-each-ref', '--sort=-creatordate', `--format=${format}`, 'refs/heads', 'refs/tags'], signal)
  let out: string
  try {
    out = await list(REF_LIST_FORMAT)
  } catch (error) {
    // git before 2.23 has no %(worktreepath).
    if (!/worktreepath/.test((error as Error).message)) throw error
    out = await list('%(refname)')
  }
  return parseRefList(out, maxTags)
}

/** Splits a `%D` decoration list into typed refs. */
export function parseRefs(decorations: string, remotes: readonly string[]): Ref[] {
  if (!decorations) return []
  return decorations.split(', ').flatMap((raw): Ref[] => {
    if (raw.startsWith('HEAD -> ')) return [{ name: raw.slice(8), kind: 'head' }]
    if (raw === 'HEAD') return [{ name: 'HEAD', kind: 'detached' }]
    if (raw.startsWith('tag: ')) return [{ name: raw.slice(5), kind: 'tag' }]
    // origin/HEAD only says which branch the remote considers default; skip it like Git GUIs do.
    if (remotes.some((r) => raw === `${r}/HEAD`)) return []
    if (remotes.some((r) => raw.startsWith(`${r}/`))) return [{ name: raw, kind: 'remote' }]
    return [{ name: raw, kind: 'branch' }]
  })
}

/**
 * Which refs a log walks from. Stashes are listed apart (readStashes): from `--all` only the
 * newest would show, as a merge with its helper commits. Orca's own refs (a snapshot commit per
 * agent turn under refs/orca/checkpoints, and the like) aren't the user's history, so they are
 * left out too. Without remote branches, what only they reach is left out. `--exclude` must come
 * before `--all`.
 */
const logScope = (showRemotes: boolean) => [
  '--exclude=refs/stash',
  '--exclude=refs/orca/*',
  ...(showRemotes ? [] : ['--exclude=refs/remotes/*']),
  '--all'
]

function parseLog(out: string, remotes: readonly string[]): (Commit & { body: string })[] {
  return out
    .split(RECORD)
    .map((record) => record.replace(/^\r?\n/, ''))
    .filter((record) => record.length > 0)
    .map((record) => {
      const [hash, shortHash, parents, author, at, refs, subject, ...body] = record.split(FIELD)
      return {
        hash,
        shortHash,
        parents: parents ? parents.split(' ') : [],
        author,
        authoredAt: Number(at) * 1000,
        subject,
        refs: parseRefs(refs, remotes),
        body: body.join(FIELD)
      }
    })
}

const SEARCH_FORMAT = ['%H', '%h', '%P', '%an', '%at', '%D', '%s', '%b'].join('%x1f') + '%x1e'

/**
 * Commits that have every term in their message, or that a branch or tag having every term
 * points at; newest first, at most `limit`. A match in the body only comes with its line.
 */
export async function searchCommits(
  cwd: string,
  terms: readonly string[],
  opts: { limit: number; remotes: readonly string[]; showRemotes?: boolean; scope?: SearchScope },
  signal?: AbortSignal
): Promise<{ commits: Commit[]; truncated: boolean }> {
  if (terms.length === 0) return { commits: [], truncated: false }
  const showRemotes = opts.showRemotes ?? true
  // The current branch's history is what HEAD reaches, detached or not.
  const scope = opts.scope === 'branch' ? ['HEAD'] : logScope(showRemotes)
  const prefix = hashPrefix(terms)
  const [byHash, byMessage, decorated] = await Promise.all([
    prefix ? commitByHash(cwd, prefix, { ...opts, showRemotes }, signal) : null,
    git(
      cwd,
      // -F: the words are text, not patterns. --all-match: every word, not any.
      ['log', ...scope, '-i', '-F', '--all-match', ...terms.map((term) => `--grep=${term}`), `--max-count=${opts.limit + 1}`, `--format=${SEARCH_FORMAT}`],
      signal
    ).catch(noCommits),
    git(cwd, ['log', ...scope, '--simplify-by-decoration', `--format=${FORMAT}`], signal).catch(noCommits)
  ])
  const found = new Map<string, Commit>()
  for (const { body, ...commit } of parseLog(byMessage, opts.remotes)) {
    const excerpt = hasAllTerms(commit.subject, terms) ? null : excerptOf(body, terms)
    found.set(commit.hash, excerpt ? { ...commit, excerpt } : commit)
  }
  for (const { body: _, ...commit } of parseLog(decorated, opts.remotes)) {
    const names = commit.refs.filter((ref) => ref.kind !== 'detached' && (opts.showRemotes !== false || ref.kind !== 'remote'))
    if (!found.has(commit.hash) && names.some((ref) => hasAllTerms(ref.name, terms))) found.set(commit.hash, commit)
  }
  const commits = [...found.values()].sort((a, b) => b.authoredAt - a.authoredAt)
  // The commit the query names by hash comes first, whatever its date.
  if (byHash) commits.unshift(found.get(byHash.hash) ?? byHash)
  const unique = byHash ? commits.filter((c, i) => i === 0 || c.hash !== byHash.hash) : commits
  return { commits: unique.slice(0, opts.limit), truncated: unique.length > opts.limit }
}

/**
 * The commit whose hash starts with `prefix`, when the searched refs reach it: null when none does,
 * the prefix is ambiguous, or it is only a branch or tag named like a hash.
 */
async function commitByHash(
  cwd: string,
  prefix: string,
  opts: { remotes: readonly string[]; showRemotes: boolean; scope?: SearchScope },
  signal?: AbortSignal
): Promise<Commit | null> {
  const isAncestorOfHead = (hash: string) =>
    git(cwd, ['merge-base', '--is-ancestor', hash, 'HEAD'], signal).then(
      () => true,
      () => false
    )
  try {
    // `prefix` is hex only, so git cannot read it as an option.
    const out = await git(cwd, ['log', '-1', '--no-walk', `--format=${FORMAT}`, `${prefix}^{commit}`, '--'], signal)
    const commit = parseLog(out, opts.remotes)[0]
    if (!commit?.hash.startsWith(prefix)) return null
    if (await isAncestorOfHead(commit.hash)) return commit
    if (opts.scope === 'branch') return null
    const refs = ['refs/heads', 'refs/tags', ...(opts.showRemotes ? ['refs/remotes'] : [])]
    const reaching = await git(cwd, ['for-each-ref', '--count=1', `--contains=${commit.hash}`, '--format=%(refname)', ...refs], signal)
    return reaching.trim() ? commit : null
  } catch {
    return null // unknown or ambiguous
  }
}

/** A repo with no commits yet has nothing to log. */
function noCommits(error: Error): string {
  // `HEAD` named outright (a search of the current branch) is an unknown revision there.
  if (/does not have any commits|bad default revision|unknown revision/i.test(error.message)) return ''
  throw error
}

export async function readCommits(
  cwd: string,
  opts: { skip: number; limit: number; remotes: readonly string[]; showRemotes?: boolean },
  signal?: AbortSignal
): Promise<Commit[]> {
  const out = await git(
    cwd,
    ['log', ...logScope(opts.showRemotes ?? true), '--topo-order', `--skip=${opts.skip}`, `--max-count=${opts.limit}`, `--format=${FORMAT}`],
    signal
  ).catch(noCommits)
  return parseLog(out, opts.remotes).map(({ body: _, ...commit }) => commit)
}

// hash, parents, author name/email/time, committer name/email/time, then the raw message last
// (it may contain anything, so everything after the 8th separator is the message).
const DETAILS_FORMAT = ['%H', '%P', '%an', '%ae', '%at', '%cn', '%ce', '%ct', '%B'].join('%x1f')
const STATUSES = new Set<string>(['A', 'M', 'D', 'R', 'C', 'T', 'U', 'X'])

const FULL_HASH = /^[0-9a-f]{40,64}$/

/**
 * The commit `rev` names, as its full hash with its parents' after it. A hex string may as well
 * name a blob or a tree, whose content `git show` would print: nothing read from an object goes
 * into git arguments unless it is a hash that came from here.
 */
export async function resolveCommit(cwd: string, rev: string, signal?: AbortSignal): Promise<{ hash: string; parents: string[] }> {
  const hash = (await git(cwd, ['rev-parse', '--verify', '--quiet', `${rev}^{commit}`], signal)).trim()
  if (!FULL_HASH.test(hash)) throw new Error(`Not a commit: ${rev}`)
  const [, ...parents] = (await git(cwd, ['rev-list', '--parents', '-n', '1', hash], signal)).trim().split(' ')
  if (!parents.every((parent) => FULL_HASH.test(parent))) throw new Error(`Not a commit: ${rev}`)
  return { hash, parents }
}

/**
 * Parses `git diff-tree -r -z --raw --numstat` output: every raw record first
 * (`:modes shas status\0path\0[dst\0]`), then the numstat records in the same order
 * (`added\tdeleted\tpath\0` or, for renames, `added\tdeleted\t\0src\0dst\0`).
 */
export function parseDiffTree(out: string): FileChange[] {
  const tokens = out.split('\0')
  const files: FileChange[] = []
  const stats: Array<[number | null, number | null]> = []
  let i = 0
  while (i < tokens.length) {
    const token = tokens[i++]
    if (token === '') continue
    if (token.startsWith(':')) {
      const code = token.slice(1).split(' ')[4] ?? 'X'
      const letter = code[0]
      const status = (STATUSES.has(letter) ? letter : 'X') as FileStatus
      const first = tokens[i++]
      if (status === 'R' || status === 'C') files.push({ status, from: first, path: tokens[i++], added: null, deleted: null })
      else files.push({ status, path: first, added: null, deleted: null })
      continue
    }
    const [added, deleted, path] = token.split('\t')
    if (path === '') i += 2 // rename: source and destination follow as their own tokens
    const count = (n: string) => (n === '-' ? null : Number(n))
    stats.push([count(added), count(deleted)])
  }
  stats.forEach(([added, deleted], n) => {
    if (files[n]) Object.assign(files[n], { added, deleted })
  })
  return files
}

export async function readCommitDetails(
  cwd: string,
  hash: string,
  maxFiles: number,
  signal?: AbortSignal
): Promise<CommitDetails> {
  const { hash: full, parents: parentList } = await resolveCommit(cwd, hash, signal)
  const out = await git(cwd, ['show', '-s', '--no-show-signature', `--format=${DETAILS_FORMAT}`, full], signal)
  const fields = out.split(FIELD)
  const [, , author, authorEmail, at, committer, committerEmail, ct] = fields
  const comparedTo = parentList[0] ?? null
  // Merges are compared with their first parent, the root commit with the empty tree.
  const range = comparedTo ? [comparedTo, full] : ['--root', full]
  const diff = await git(cwd, ['diff-tree', '-r', '-z', '-M', '--raw', '--numstat', '--no-commit-id', ...range], signal)
  const files = parseDiffTree(diff)
  return {
    hash: full,
    parents: parentList,
    author,
    authorEmail,
    authoredAt: Number(at) * 1000,
    committer,
    committerEmail,
    committedAt: Number(ct) * 1000,
    message: fields.slice(8).join(FIELD).replace(/\s+$/, ''),
    comparedTo,
    files: files.slice(0, maxFiles),
    filesTruncated: files.length > maxFiles
  }
}

// Untracked files have no numstat; count their lines here, up to this size.
const MAX_COUNTED_BYTES = 1024 * 1024

/** Lines in a new file, or null when it looks binary, is too big or can't be read. */
async function countLines(path: string): Promise<number | null> {
  try {
    const { size } = await stat(path)
    if (size > MAX_COUNTED_BYTES) return null
    const data = await readFile(path)
    if (data.includes(0)) return null
    if (data.length === 0) return 0
    let lines = 0
    for (const byte of data) if (byte === 10) lines++
    return data[data.length - 1] === 10 ? lines : lines + 1
  } catch {
    return null
  }
}

/**
 * Everything not committed yet: staged and unstaged changes against HEAD in one diff (like
 * `git diff HEAD`), then the untracked files that `.gitignore` doesn't exclude.
 */
export async function readWorktreeChanges(cwd: string, maxFiles: number, signal?: AbortSignal): Promise<WorktreeChanges> {
  const [head, diff, others, top] = await Promise.all([
    git(cwd, ['rev-parse', '--verify', 'HEAD'], signal),
    git(cwd, ['diff', 'HEAD', '-z', '-M', '--raw', '--numstat'], signal),
    git(cwd, ['ls-files', '--others', '--exclude-standard', '--full-name', '-z', '--', ':/'], signal),
    git(cwd, ['rev-parse', '--show-toplevel'], signal)
  ])
  const files = parseDiffTree(diff)
  const root = await fsPath(cwd, top.trim())
  const untracked = others.split('\0').filter(Boolean)
  const room = Math.max(0, maxFiles - files.length)
  const counted = await Promise.all(
    untracked.slice(0, room).map(async (path): Promise<FileChange> => {
      const added = await countLines(join(root, path))
      return { status: 'A', path, added, deleted: added === null ? null : 0, untracked: true }
    })
  )
  const all = files.concat(counted)
  return {
    head: head.trim(),
    files: all.slice(0, maxFiles),
    filesTruncated: files.length + untracked.length > maxFiles
  }
}

/** A patch is sent whole up to this many bytes of JSON: under the 1 MiB answer cap, with room for the rest. */
export const MAX_PATCH = 800_000
// What the patch weighs in the answer: non-ASCII text and escapes take several bytes a character.
const answerBytes = (patch: string) => Buffer.byteLength(JSON.stringify(patch))
// Context lines that take in any whole file, so both sides can be read top to bottom.
const WHOLE_FILE = 1_000_000
// An untracked file bigger than this is not read: it is reported like a binary one.
const MAX_UNTRACKED_BYTES = 8 * 1024 * 1024

/** A patch that adds every line of an untracked file, which git itself has no diff for. */
async function untrackedPatch(path: string, file: string): Promise<string> {
  const binary = `Binary files /dev/null and b/${file} differ\n`
  const { size } = await stat(path)
  if (size > MAX_UNTRACKED_BYTES) return binary
  const data = await readFile(path)
  if (data.includes(0)) return binary
  const lines = data.toString('utf8').split('\n')
  if (lines[lines.length - 1] === '') lines.pop()
  if (lines.length === 0) return ''
  return `--- /dev/null\n+++ b/${file}\n@@ -0,0 +1,${lines.length} @@\n${lines.map((line) => `+${line}`).join('\n')}\n`
}

/**
 * One file's diff: a commit against its first parent (nothing, for a root commit), or the working
 * tree against HEAD. `target.file` and `target.from` are relative to the repository root, as the
 * file lists give them. The whole file is sent as context; when that is over `maxPatch`, only the
 * changed regions are, and past that the patch is cut.
 */
export async function readFileDiff(
  cwd: string,
  target: DiffTarget,
  signal?: AbortSignal,
  maxPatch = MAX_PATCH
): Promise<FileDiff> {
  const { rev, file, from } = target
  // Pathspecs are relative to cwd, which may sit below the repository root.
  const prefix = (await git(cwd, ['rev-parse', '--show-prefix'], signal)).trim()
  const up = prefix.split('/').filter(Boolean).map(() => '../').join('')
  let paths = [...(from ? [up + from] : []), up + file]
  // --literal-pathspecs: a name like `[id].tsx` is that file, not a pattern.
  const options = (context: number) => ['-M', '--no-ext-diff', `--unified=${context}`]
  let oldRev: string | null
  let newRev: string | null
  let command: (context: number) => string[]
  if (rev === WORKTREE_REV) {
    oldRev = (await git(cwd, ['rev-parse', '--verify', 'HEAD'], signal)).trim()
    newRev = null
    command = (context) => ['--literal-pathspecs', 'diff', 'HEAD', ...options(context), '--', ...paths]
  } else {
    const { hash: full, parents } = await resolveCommit(cwd, rev, signal)
    const parent = parents[0]
    oldRev = parent ?? null
    newRev = full
    const range = parent ? [parent, full] : ['--root', full]
    command = (context) => ['--literal-pathspecs', 'diff-tree', '-p', '--no-commit-id', ...options(context), ...range, '--', ...paths]
  }

  let patch = await git(cwd, command(WHOLE_FILE), signal)
  let partial = false
  if (from && /^similarity index 100%$/m.test(patch) && !/^@@ /m.test(patch)) {
    // Renamed without a change: git prints headers and no lines, so show the file as it is under
    // its new name. Alone in the pathspec it has no source to be a rename of: every line is added.
    paths = [up + file]
    patch = await git(cwd, command(WHOLE_FILE), signal)
  }
  if (patch === '' && rev === WORKTREE_REV) {
    const others = await git(cwd, ['--literal-pathspecs', 'ls-files', '--others', '--exclude-standard', '--', up + file], signal)
    if (others.trim() !== '') {
      const top = (await git(cwd, ['rev-parse', '--show-toplevel'], signal)).trim()
      patch = await untrackedPatch(join(await fsPath(cwd, top), file), file)
      oldRev = null
    }
  } else if (answerBytes(patch) > maxPatch) {
    patch = await git(cwd, command(3), signal)
    partial = true
  }
  const truncated = answerBytes(patch) > maxPatch
  if (truncated) partial = true
  // Cut at a line end, by the share of the patch that fits, until what is left does.
  for (let size = answerBytes(patch); size > maxPatch; size = answerBytes(patch)) {
    const keep = Math.floor((patch.length * maxPatch * 0.95) / size)
    patch = patch.slice(0, patch.lastIndexOf('\n', Math.max(keep - 1, 0)) + 1)
  }
  return { file, ...(from ? { from } : {}), oldRev, newRev, patch, partial, truncated }
}

/** The worktree's own git dir (HEAD, index) and the shared one (refs, packed-refs), as `fs` paths. */
export async function gitDirs(cwd: string): Promise<{ gitDir: string; commonDir: string }> {
  const out = await git(cwd, ['rev-parse', '--path-format=absolute', '--git-dir', '--git-common-dir'])
  const [gitDir, commonDir] = out.trim().split(/\r?\n/)
  return { gitDir: await fsPath(cwd, gitDir), commonDir: await fsPath(cwd, commonDir) }
}

export async function currentBranch(cwd: string): Promise<string | null> {
  const out = (await git(cwd, ['branch', '--show-current'])).trim()
  return out.length > 0 ? out : null
}

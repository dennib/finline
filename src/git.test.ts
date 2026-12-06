import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { git, parseDiffTree, parseQuery, parseRefList, parseStatus, readCommits, readRefList, readStashes, readUntrackedOfStash, readWorktreeChanges, stashAt } from './git.ts'

const Z = '0000000000000000000000000000000000000000'
const raw = (status: string) => `:100644 100644 ${Z} ${Z} ${status}`

test('pairs raw records with numstat, including renames and binaries', () => {
  const out = [
    raw('A'), 'added.txt',
    raw('M'), 'bin.dat',
    raw('R087'), 'old.txt', 'new.txt',
    '1\t0\tadded.txt',
    '-\t-\tbin.dat',
    '1\t0\t', 'old.txt', 'new.txt',
    ''
  ].join('\0')
  assert.deepEqual(parseDiffTree(out), [
    { status: 'A', path: 'added.txt', added: 1, deleted: 0 },
    { status: 'M', path: 'bin.dat', added: null, deleted: null },
    { status: 'R', from: 'old.txt', path: 'new.txt', added: 1, deleted: 0 }
  ])
})

test('keeps paths with tabs and spaces whole', () => {
  const out = [raw('D'), 'dir with space/a\tb.txt', '0\t3\tdir with space/a\tb.txt', ''].join('\0')
  assert.deepEqual(parseDiffTree(out), [{ status: 'D', path: 'dir with space/a\tb.txt', added: 0, deleted: 3 }])
})

test('an empty diff has no files', () => {
  assert.deepEqual(parseDiffTree(''), [])
})

test('status counts staged, unstaged, untracked and conflicted paths', () => {
  const Z = '0000000000000000000000000000000000000000'
  const out = [
    '# branch.oid abc', '# branch.head feat', '# branch.upstream origin/feat', '# branch.ab +2 -3',
    `1 M. N... 100644 100644 100644 ${Z} ${Z} staged.txt`,
    `1 .M N... 100644 100644 100644 ${Z} ${Z} unstaged.txt`,
    `1 MM N... 100644 100644 100644 ${Z} ${Z} both.txt`,
    `2 R. N... 100644 100644 100644 ${Z} ${Z} R100 new.txt`, 'old.txt',
    `u UU N... 100644 100644 100644 100644 ${Z} ${Z} ${Z} conflict.txt`,
    '? untracked.txt',
    ''
  ].join('\0')
  assert.deepEqual(parseStatus(out), {
    branch: 'feat', head: 'abc', upstream: 'origin/feat', ahead: 2, behind: 3,
    staged: 3, unstaged: 2, untracked: 1, conflicts: 1
  })
  const detached = parseStatus(['# branch.oid abc', '# branch.head (detached)', ''].join('\0'))
  assert.equal(detached.branch, null)
  assert.equal(detached.upstream, null)
})

test('worktree changes list staged, unstaged and untracked files against HEAD', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'finline-wt-'))
  try {
    const run = (...args: string[]) => git(dir, args)
    await run('init', '-q')
    await run('config', 'user.email', 'test@example.com')
    await run('config', 'user.name', 'Test')
    await writeFile(join(dir, 'kept.txt'), 'a\nb\n')
    await writeFile(join(dir, 'gone.txt'), 'x\n')
    await writeFile(join(dir, '.gitignore'), 'ignored.txt\n')
    await run('add', '.')
    await run('commit', '-q', '-m', 'init')
    await writeFile(join(dir, 'kept.txt'), 'a\nb\nc\n') // unstaged edit
    await writeFile(join(dir, 'staged.txt'), 'one\n')
    await run('add', 'staged.txt')
    await rm(join(dir, 'gone.txt'))
    await mkdir(join(dir, 'sub'))
    await writeFile(join(dir, 'sub', 'new.txt'), '1\n2\n3') // untracked, no final newline
    await writeFile(join(dir, 'ignored.txt'), 'nope\n')

    const changes = await readWorktreeChanges(join(dir, 'sub'), 100) // from a subfolder too
    const byPath = Object.fromEntries(changes.files.map((f) => [f.path, f]))
    assert.deepEqual(Object.keys(byPath).sort(), ['gone.txt', 'kept.txt', 'staged.txt', 'sub/new.txt'])
    assert.deepEqual(byPath['kept.txt'], { status: 'M', path: 'kept.txt', added: 1, deleted: 0 })
    assert.deepEqual(byPath['staged.txt'], { status: 'A', path: 'staged.txt', added: 1, deleted: 0 })
    assert.deepEqual(byPath['gone.txt'], { status: 'D', path: 'gone.txt', added: 0, deleted: 1 })
    assert.deepEqual(byPath['sub/new.txt'], { status: 'A', path: 'sub/new.txt', added: 3, deleted: 0, untracked: true })
    assert.match(changes.head, /^[0-9a-f]{40}$/)
    assert.equal(changes.filesTruncated, false)

    const capped = await readWorktreeChanges(dir, 2)
    assert.equal(capped.files.length, 2)
    assert.equal(capped.filesTruncated, true)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('stashes are listed apart from the graph, with their base and untracked files', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'finline-stash-'))
  try {
    const run = (...args: string[]) => git(dir, args)
    await run('init', '-q', '-b', 'main')
    await run('config', 'user.email', 'test@example.com')
    await run('config', 'user.name', 'Test')
    await writeFile(join(dir, 'a.txt'), 'a\n')
    await run('add', '.')
    await run('commit', '-q', '-m', 'init')
    const head = (await run('rev-parse', 'HEAD')).trim()
    assert.deepEqual(await readStashes(dir, 10), [])

    await writeFile(join(dir, 'a.txt'), 'a\nb\n')
    await run('stash', 'push', '-q')
    await writeFile(join(dir, 'a.txt'), 'a\nc\n')
    await writeFile(join(dir, 'new.txt'), 'n\n')
    await run('stash', 'push', '-q', '--include-untracked', '-m', 'with: a colon')

    const stashes = await readStashes(dir, 10)
    assert.deepEqual(
      stashes.map((s) => [s.index, s.message, s.branch, s.base, Boolean(s.untracked)]),
      [
        [0, 'with: a colon', 'main', head, true],
        [1, 'WIP on main', 'main', head, false]
      ]
    )
    assert.equal(await stashAt(dir, 1), stashes[1].hash)
    assert.equal(await stashAt(dir, 2), null)
    assert.deepEqual(await readUntrackedOfStash(dir, stashes[0].untracked!), [
      { status: 'A', path: 'new.txt', added: 1, deleted: 0, untracked: true }
    ])
    // The graph has the real commit only: no stash, no helper commits.
    assert.deepEqual((await readCommits(dir, { skip: 0, limit: 10, remotes: [] })).map((c) => c.hash), [head])
    assert.equal((await readStashes(dir, 1)).length, 1)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('parseRefList splits branches from tags and caps the tags', () => {
  const out = ['refs/heads/main\0/repo', 'refs/tags/v2\0', 'refs/heads/feat/x\0', 'refs/tags/v1\0', ''].join('\n')
  assert.deepEqual(parseRefList(out, 10), {
    branches: [
      { name: 'main', worktree: '/repo' },
      { name: 'feat/x', worktree: null }
    ],
    tags: ['v2', 'v1'],
    tagsTruncated: false
  })
  assert.deepEqual(parseRefList(out, 1).tags, ['v2'])
  assert.equal(parseRefList(out, 1).tagsTruncated, true)
  // Without %(worktreepath) (git before 2.23) a line is the ref name alone.
  assert.deepEqual(parseRefList('refs/heads/main\n', 10).branches, [{ name: 'main', worktree: null }])
})

test('readRefList reads local branches with their worktree, and tags', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'finline-refs-'))
  try {
    const run = (...args: string[]) => git(dir, args)
    await run('init', '-q', '-b', 'main')
    await run('config', 'user.email', 'test@example.com')
    await run('config', 'user.name', 'Test')
    await writeFile(join(dir, 'a.txt'), 'a\n')
    await run('add', '.')
    await run('commit', '-q', '-m', 'init')
    await run('branch', 'feat/x')
    await run('tag', 'v1.0')
    await run('update-ref', 'refs/remotes/origin/main', 'HEAD') // remote branches stay out

    const refs = await readRefList(dir, 100)
    assert.deepEqual(refs.branches.map((b) => b.name).sort(), ['feat/x', 'main'])
    assert.ok(refs.branches.find((b) => b.name === 'main')?.worktree)
    assert.equal(refs.branches.find((b) => b.name === 'feat/x')?.worktree, null)
    assert.deepEqual(refs.tags, ['v1.0'])

    await run('switch', '-q', '--detach', 'refs/tags/v1.0') // what checkoutTag runs
    assert.equal((await run('rev-parse', '--abbrev-ref', 'HEAD')).trim(), 'HEAD')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('search matches subject, body or hash as plain text, ignoring case', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'finline-search-'))
  try {
    const run = (...args: string[]) => git(dir, args)
    await run('init', '-q', '-b', 'main')
    await run('config', 'user.email', 'test@example.com')
    await run('config', 'user.name', 'Test')
    const commit = async (...messages: string[]) => {
      await run('commit', '-q', '--allow-empty', ...messages.flatMap((m) => ['-m', m]))
      return (await run('rev-parse', 'HEAD')).trim()
    }
    const subject = await commit('Add Login page')
    const body = await commit('Fix crash', 'Some context.\n  Closes   [DEV-245] for good  ')
    const meta = await commit('Bump c++ build (#10)', 'Pass --flag to foo.bar')
    const long = await commit('Long body', `${'a '.repeat(200)}NEEDLE ${'b '.repeat(200)}`)
    const other = await commit('fooXbar D flag')
    const find = (query: string, skip = 0, limit = 10) => readCommits(dir, { skip, limit, remotes: [], query })
    const hashes = async (query: string) => (await find(query)).map((c) => c.hash)

    assert.deepEqual(await hashes('Login page'), [subject])
    assert.deepEqual(await hashes('  lOGIN  '), [subject])
    assert.equal((await find('login'))[0].bodyMatch, undefined)

    const [found] = await find('dev-245')
    assert.equal(found.hash, body)
    assert.equal(found.subject, 'Fix crash')
    assert.equal(found.bodyMatch, 'Closes [DEV-245] for good')

    // Multiple whitespace-separated terms all have to match (AND), across subject and body.
    assert.deepEqual(await hashes('dev 245'), [body])
    assert.equal((await find('dev 245'))[0].bodyMatch, 'Closes [DEV-245] for good')
    assert.deepEqual(await hashes('crash dev 245'), [body])
    assert.equal((await find('crash dev 245'))[0].bodyMatch, 'Closes [DEV-245] for good')
    // Quoted phrases stay whole, so spaces inside quotes are matched literally.
    assert.deepEqual(await hashes('"dev 245"'), [])
    assert.deepEqual(await hashes('"for good" crash'), [body])
    assert.deepEqual(parseQuery('  dev  "for good"  ""  "open '), ['dev', 'for good', 'open'])

    assert.deepEqual(await hashes('[DEV-245]'), [body])
    assert.deepEqual(await hashes('(#10)'), [meta])
    assert.deepEqual(await hashes('c++'), [meta])
    assert.deepEqual(await hashes('--flag'), [meta])
    assert.deepEqual(await hashes('foo.bar'), [meta])
    assert.deepEqual(await hashes('no such thing'), [])

    const cut = (await find('needle'))[0]
    assert.equal(cut.hash, long)
    assert.match(cut.bodyMatch!, /^….*NEEDLE.*…$/)
    assert.ok(cut.bodyMatch!.length <= 142)

    assert.deepEqual(await hashes(subject.slice(0, 7)), [subject])
    assert.deepEqual(await hashes(subject.slice(0, 7).toUpperCase()), [subject])

    // A hash match comes first and takes one place in the paging.
    const prefix = other.slice(0, 8)
    const first = await commit(`mentions ${prefix} once`)
    const second = await commit(`mentions ${prefix} twice`)
    assert.deepEqual(await hashes(prefix), [other, second, first])
    assert.deepEqual((await find(prefix, 0, 2)).map((c) => c.hash), [other, second])
    assert.deepEqual((await find(prefix, 2, 2)).map((c) => c.hash), [first])

    // A branch named like a hash is not a hash match.
    await run('branch', 'cafe', subject)
    assert.deepEqual(await hashes('cafe'), [])

    // Results carry their source branch, and scope='current' limits matches to HEAD.
    await run('checkout', '-q', '-b', 'feat/linear')
    const onFeature = await commit('Handle feature', 'Refs DEV-999')
    await run('checkout', '-q', 'main')
    const allBranchMatches = await readCommits(dir, { skip: 0, limit: 10, remotes: [], query: 'dev-999', branch: 'main' })
    assert.deepEqual(allBranchMatches.map((c) => c.hash), [onFeature])
    assert.deepEqual(allBranchMatches[0].source, { name: 'feat/linear', kind: 'branch' })
    const currentOnly = await readCommits(dir, { skip: 0, limit: 10, remotes: [], query: 'dev-999', scope: 'current', branch: 'main' })
    assert.deepEqual(currentOnly, [])
    const onMain = await readCommits(dir, { skip: 0, limit: 10, remotes: [], query: 'dev-245', scope: 'current', branch: 'main' })
    assert.deepEqual(onMain.map((c) => c.hash), [body])
    assert.deepEqual(onMain[0].source, { name: 'main', kind: 'head' })

    // Without a query the graph's commits carry no excerpt or source.
    const all = await readCommits(dir, { skip: 0, limit: 10, remotes: [] })
    assert.equal(all.length, 8)
    assert.ok(all.every((c) => !('bodyMatch' in c) && !('source' in c)))
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

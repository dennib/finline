import assert from 'node:assert/strict'
import { test } from 'node:test'
import { isRev, isSafeRelPath, WORKTREE_REV } from './target.ts'

test('a rev is a hex hash or the uncommitted changes', () => {
  for (const good of [WORKTREE_REV, 'abc1234', 'ABC1234', '0'.repeat(40), 'f'.repeat(64)]) assert.equal(isRev(good), true, good)
  for (const bad of ['', 'abc', 'HEAD', 'main', '--output=x', 'abc1234 ', 'g'.repeat(40), 'f'.repeat(65)]) {
    assert.equal(isRev(bad), false, JSON.stringify(bad))
  }
})

test('refuses paths that leave the repository', () => {
  for (const bad of ['', '../x', 'a/../../x', '/etc/passwd', 'C:\\x', '\\\\server\\share', 'a\0b', 'a\\..\\b']) {
    assert.equal(isSafeRelPath(bad), false, JSON.stringify(bad))
  }
  for (const good of ['a', 'src/[id].tsx', 'dir with space/file..name', '.hidden/..x']) {
    assert.equal(isSafeRelPath(good), true, good)
  }
})

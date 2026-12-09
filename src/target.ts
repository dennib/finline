// Which file's diff to show: checked by the worker before any of it reaches git arguments.
// Pure and free of Node APIs: the worker and the panel both use it, and `node --test` covers it.

/** `rev` of the uncommitted changes: the working tree against HEAD. */
export const WORKTREE_REV = 'worktree'

/** A commit hash, or `WORKTREE_REV`. */
export const isRev = (value: string) => value === WORKTREE_REV || /^[0-9a-f]{4,64}$/i.test(value)

/** A path relative to the repository root that stays inside it. */
export function isSafeRelPath(path: string): boolean {
  if (path.length === 0 || path.includes('\0')) return false
  if (/^([\\/]|[A-Za-z]:)/.test(path)) return false
  return !path.split(/[\\/]/).includes('..')
}

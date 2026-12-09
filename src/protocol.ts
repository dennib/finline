// Panel <-> worker contract, shared by the panel and src/worker.ts.
import type { ActionResult, Candidate, DetailsLoad, DiffLoad, DiffTarget, GitAction, GraphLoad, RefsLoad, SearchLoad, SearchScope, StatusLoad, WorktreeLoad } from './types'

declare module 'orca' {
  interface PluginRequests {
    /**
     * Resolves the focused workspace's repo and reads `limit` commits after `skip`.
     * `preferredPath` shows another local workspace's repo instead: the person's pick, which also
     * settles workspaces that share a name and branch. `remotes: false` leaves out the commits only
     * remote branches reach.
     */
    'graph.load': { input: { limit?: number; skip?: number; preferredPath?: string; remotes?: boolean }; output: GraphLoad }
    /** Every local workspace's repo, for the panel's repository menu. */
    'repo.list': { input: Record<string, never>; output: { repos: Candidate[] } }
    /**
     * Commits whose subject or body has every word of `query`, or that a branch or tag with every
     * word points at, and the one whose hash starts with a lone hex word. `remotes: false` leaves out
     * what only remote branches reach, as in `graph.load`; `scope: 'branch'` searches only what HEAD reaches.
     */
    'graph.search': { input: { path: string; query: string; remotes?: boolean; scope?: SearchScope }; output: SearchLoad }
    /** One file's diff, for the diff view: a commit against its first parent, or the working tree against HEAD. */
    'file.diff': { input: { path: string } & DiffTarget; output: DiffLoad }
    /**
     * Full message, author/committer and changed files of one commit in a repo `graph.load` returned.
     * For a stash, `untracked` is its untracked-files commit, whose files are added to the list.
     */
    'commit.details': { input: { path: string; hash: string; untracked?: string }; output: DetailsLoad }
    /** Uncommitted changes (staged, unstaged, untracked) against HEAD, as a file list. */
    'worktree.changes': { input: { path: string }; output: WorktreeLoad }
    /** Branch, upstream, ahead/behind, uncommitted changes and any stopped merge or rebase. */
    'repo.status': { input: { path: string }; output: StatusLoad }
    /** Local branches (with the worktree that holds each) and tags, for the branch switcher. */
    'refs.list': { input: { path: string }; output: RefsLoad }
    /** Runs one git action in the background, without prompts. */
    'git.run': { input: { path: string; action: GitAction }; output: ActionResult }
    /** Runs a remote action in a new Orca terminal of the workspace, where git can ask for credentials. */
    'git.terminal': { input: { path: string; action: GitAction }; output: { ok: true } | { ok: false; message: string } }
  }
  interface PluginPanelEvents {
    /** Posted when HEAD, refs or the index of the watched repo change. */
    'repo.changed': { path: string }
    /** Posted when a file in the watched repo's working tree changes (outside the git dir). */
    'worktree.changed': { path: string }
  }
}

# AGENTS.md

Guidance for coding agents (Claude Code, Codex and others) working in this repository.

## What this is

Finline is an [Orca](https://onorca.dev) plugin (Orca: a desktop IDE that runs coding agents in parallel git worktrees). It draws a git graph of the focused worktree in Orca's right sidebar. The plugin folder *is* the repo: `orca-plugin.json` at the root, TypeScript sources shipped as-is. **There is no build step and no `package.json`.** Orca transpiles `.ts` itself, strips types only and never type-checks.

Orca's plugin docs live in `stablyai/orca` under `docs/reference/`: `plugin-authoring.md`, `plugin-manifest.md`, `plugin-host-api.md`, `plugin-declarative-ui.md`. Read the relevant one before using a host API or manifest field. The API is Alpha and the docs are the source of truth.

## Commands

```sh
node --test src/*.test.ts                                        # layout, git parser, diff, highlighting and action tests (Node >= 22.18 strips types)
node --test --test-name-pattern="merge" src/layout.test.ts       # a single test
orca plugin validate .                                           # manifest checks the catalog runs
orca plugin dev load . [--approve <fingerprint>]                 # load as dev plugin `local.finline`
orca plugin dev watch .                                          # load + stream logs + reload on save
orca plugin dev request . graph.load --data '{"limit":5}'        # call a worker handler without the panel
orca plugin shot local.finline [--width 340] [--out file.png]    # PNG of the panel as Orca draws it
orca plugin logs local.finline                                   # worker `orca.log` + frame console.warn/error
```

- A first `dev load` (or one after adding capabilities) prints an approval fingerprint. Approving grants full access, so **ask the user before passing `--approve`**.
- To show another repo in the panel, put its path in `.orca/dev-repo.txt`. `.orca/` is git-ignored and Orca's watcher skips it, so saving it doesn't reload the panel. Trigger a refresh with a ref change, e.g. `git update-ref refs/x HEAD && git update-ref -d refs/x`.
- `orca plugin types`, `orca plugin check` and `orca plugin test` are broken on this Windows install (missing `orca.d.ts`, the test resolver refuses `orca-runtime.mjs`). So there are no Orca typings or test kit. The frame declares the `window.orca` surface it uses at the top of `src/graph/main.ts`.

## Architecture

Two processes talk through a typed request/post contract (`src/protocol.ts`, which augments the `orca` module). Shared data shapes live in `src/types.ts`.

**Worker** (`src/worker.ts`, `execution: trusted-worker`, a Node process):
- `graph.load {limit, skip, preferredPath?}` resolves the repo, then runs the system `git` through `src/git.ts` (`execFile`, no shell). It returns one page of `git log --exclude=refs/stash --exclude=refs/orca/* --all --topo-order` (Orca keeps a snapshot commit per agent turn under `refs/orca/checkpoints`, which isn't the user's history; the search leaves them out too) and fetches `limit + 1` commits to compute `hasMore`, plus every stash (`readStashes`: `git log -g refs/stash`, up to 100) in `stashes`. Stashes stay out of the log because `--all` would show only the newest, as a merge with its helper commits.
- `repo.list` returns every local workspace from `workspace.list` (path, folder name, branch) for the panel's repository menu. A `preferredPath` that is one of them makes `graph.load` show that repo instead of the focused workspace's (`resolvedBy: 'pinned'`); any other path is ignored, so the panel can never point git at an arbitrary folder.
- `commit.details {path, hash, untracked?}` returns one commit's full message, author and committer, and its changed files from `git diff-tree --raw --numstat -M` against the first parent (`--root` for a root commit). It runs only in a path `graph.load` has served and only for hex hashes. For a stash, `untracked` is its third parent (the untracked files), whose files are appended to the list, each with that commit as its `rev` to diff in.
- **Repo resolution is a workaround.** Newer hosts add a `workspaceId` to `workspace.readContext`; for a worktree it is `<projectId>::<path>`, which `workspace.list` may give its row as an identity-based id instead, so the worker matches either `id` or `projectId::path`. Workspaces of Orca's WSL runtime can be missing from `workspace.list` altogether; then the path after `::` is used when it exists in a WSL distribution. Without an id, the worker matches `workspace.list` by name and branch. Worktree workspaces are named after their branch, so two repos on the same branch collide. In that case it returns `reason: 'ambiguous'` with candidates, and the panel sends back `preferredPath`. Local workspaces have `hostId: "local"`, not `null`.
- Where git runs for a path is decided in one place, `gitCommand` in `src/git.ts`: locally or in a WSL distribution (`src/wsl.ts`). WSL repos are polled instead of watched, through `poller`.
- **Remote (SSH, `runtime:`) workspaces are not supported.** A workspace whose `workspace.list` row has a non-local `hostId` ends in `not-found` with "doesn't support remote workspaces yet". Orca's community directory forbids reading Orca's own databases or internal files (an earlier version read the SSH alias from Orca's profile DB, and 0.5.0 was held for it, issue #12), and git may run on another host only when the host is certain. Remote support can come back once the Host API exposes a workspace's host, or from an alias the user sets per `hostId` (issues #2, #4). Never guess a host from a label, environment name or folder name.
- It keeps one `fs.watch(commonDir, {recursive: true})` on the repo's git common dir, which also covers `worktrees/<name>/HEAD|index`. It filters to HEAD, refs, packed-refs and index (ignoring `.lock` and Orca's `refs/orca/`), debounces, and posts `repo.changed` to panels.
- **WSL on Windows** (`src/wsl.ts`): a repo path that is a `\\wsl.localhost\<distro>\…` / `\\wsl$\…` UNC path, or a plain Linux path (what `workspace.list` gives for workspaces in Orca's WSL runtime, with `hostId: "local"`), runs git as `wsl.exe -d <distro> --exec git -C <linux path> …`. A Linux path's distro is the default one when the path exists there, else the first from `wsl.exe -l -q` that has it (asked through `wsl.exe`, called by full path since the worker's PATH may lack System32). Paths git prints (git dir, toplevel) go back through `hostPath` to UNC for Node's `fs`. Action env vars reach git through `WSLENV`. `fs.watch` can't watch the WSL share (it throws `EISDIR`), so those repos are polled every 10 s with a checksum of refs (not `refs/orca/`)/HEAD/index/markers and of `status` + `diff --numstat` (`--no-optional-locks`, so polls never touch the index).
- A second `fs.watch` on the worktree itself (skipping `.git/`) posts `worktree.changed` after a pause in edits (500 ms, at most 3 s), so the uncommitted-changes row follows file saves.
- `worktree.changes {path}` lists everything not committed: `git diff HEAD --raw --numstat` (staged and unstaged together) plus untracked files from `git ls-files --others --exclude-standard`, whose lines it counts itself (up to 1 MiB, binaries get `null`).
- `file.diff {path, rev, file, from?}` returns one file's `git diff` (`readFileDiff` in `src/git.ts`) for the panel's diff view: a commit against its first parent (`--root` for a root commit) or, for `rev: 'worktree'`, the working tree against HEAD, with the whole file as context. Over `MAX_PATCH` (800 000 bytes as JSON) it falls back to 3 lines of context (`partial`), then cuts (`truncated`). An untracked file gets a synthesized all-added patch. A rename without a change has no lines to compare, so the file is diffed alone under its new name and comes back all added. Paths go to git with `--literal-pathspecs`. The worker checks `rev` and the paths first (`src/target.ts`: a hex hash or `worktree`, paths that stay inside the repository), then `resolveCommit` turns a hash into a full commit hash (a hex string can also name a blob, whose content `git show` would print), and only hashes from there reach git arguments. `commit.details` goes through `resolveCommit` too.
- `graph.search {path, query, remotes?, scope?}` finds commits in the whole history (`searchCommits`): those whose message has every term of the query (`git log -i -F --all-match --grep=…`, so terms are text, not patterns; a term is a word or a `"quoted phrase"`), plus those a branch or tag having every term points at (`--simplify-by-decoration`, filtered in the worker). A lone hex term of 7 to 40 digits also finds the commit whose hash starts with it (`commitByHash`: `<prefix>^{commit}`, then checked to start with the prefix, since a branch can be named like a hash, and to be reachable from the searched refs); it comes first. `scope: 'branch'` searches only what HEAD reaches. Up to 500, newest first; a match in the body only comes with its line as `excerpt`. `src/search.ts` (pure, tested) holds the query's meaning and the highlighting split, shared with the panel.
- `graph.load` and `graph.search` take `remotes: false` to leave out what only remote branches reach (`--exclude=refs/remotes/*`).
- `repo.status {path}` reads branch, upstream, ahead/behind, staged/unstaged/untracked/conflict counts (`git status --porcelain=v2 --branch -z`) and a stopped merge, rebase, cherry-pick or revert (marker files in the git dir).
- `refs.list {path}` lists local branches (each with the worktree that has it checked out, from `%(worktreepath)`) and up to 500 tags, newest first, for the branch switcher.
- `git.run {path, action}` runs one `GitAction` (`src/types.ts`). `src/actions.ts` (pure, tested) validates every name, hash and remote and turns the action into fixed git arguments; the panel never sends raw arguments. It runs with `GIT_TERMINAL_PROMPT=0` and `GIT_EDITOR=true`, stdin closed and a timeout, so nothing waits on a prompt, and classifies failures as `auth`, `conflict`, `timeout` or `failed`. One action per repo at a time. Stash actions (`stashApply`, `stashPop`, `stashDrop`, `stashBranch`) carry the stash's index and hash: git only takes `stash@{n}`, and indexes shift, so the worker first checks that `stash@{n}` still is that hash.
- `git.terminal {path, action}` is the fallback for remote actions that need credentials: it opens an Orca terminal (`terminal.create`) in the workspace with the same validated command.
- Refs come back typed (`head | branch | remote | tag | detached`) by matching `%D` decorations against `git remote` names. `<remote>/HEAD` is dropped.

**Panel** (`src/graph/`, `ui: "html"`, an isolated frame with no Node or network, talking only through `window.orca`):
- It must be an html panel: components panels (`ui: "components"`) can't draw SVG or canvas.
- `main.ts` holds all commits loaded so far, re-runs the layout over the full list on every change, and re-renders the SVG plus the DOM rows (built with `createElement`, never `innerHTML`).
- Refresh triggers: worker `repo.changed`, `workspace.changed`, and an explicit load in setup. The panel does not get the documented initial `workspace.changed` delivery.
- Clicking a commit opens its details as an expanded row right under it (`#details`, moved into `#rows`). The graph pushes the rows below down by the details' height (a `ResizeObserver` redraws it). Details are cached per hash until the repo switches.
- With uncommitted changes (from `repo.status` counts) the list starts with a virtual row, id `worktree` (never a hex hash), whose only parent is HEAD: `rows` is that row plus `commits`, and paging still counts `commits` only. Its details come from `worktree.changes`, are never cached, and reload on every status change. Its menu has one entry, Stash changes.
- Each stash is a virtual row too (`buildRows`): its hash is the stash commit's, its only parent the commit it was made on, and it sits right above that commit with a hollow node on a dashed line. A stash whose base is not in the graph goes last once everything is loaded. Its menu (`stashMenu`) has Apply, Pop, Create branch and Drop. The checkout dialogs offer to stash uncommitted changes first (`offerStash` in `guarded`), which runs `stashPush` and then the checkout.
- Modules: `frame.ts` (the `window.orca` surface), `dom.ts` (`el`, `svg`, icons, reduced motion), `overlay.ts` (context menu, dialog, toast: html panels get no native ones, and browser dialogs would block the host), `actions.ts` (git action menus, toolbar, banner, and the confirm → `git.run` → toast flow).
- The header's branch chip is a dropdown (`initBranchSwitcher`): it asks `refs.list` when it opens and lists local branches and tags, with a filter field past 8 entries. A branch runs `checkout` (`git switch`), a tag `checkoutTag` (`git switch --detach refs/tags/<name>`, always confirmed). A branch held by another worktree is disabled, since git would refuse it. The chip also shows on a detached HEAD.
- Toolbar buttons get a tooltip from `tooltip` in `overlay.ts`, not `title`: a label plus the git command the click runs, built with `buildArgs`.
- The lens in the header opens a search bar under it (in the flow, so it never covers results). While a query is on, `rows` are the worker's `graph.search` results plus matching stashes instead of the graph: nodes without lines (parents are dropped for the layout only), the words marked with `<mark>` in subjects, badges, the matched body line and the open details. Paging stops, and a refresh re-runs the search. Closing the bar keeps the search; clearing the field ends it. The branch button in the bar searches only the current branch. A result's details have Show in graph (and its parent links do the same): it ends the search and loads pages until the commit is in the graph, then centres it. Ctrl/⌘+F or `/` opens the bar, Esc clears then closes it, ArrowDown/Enter go to the results and ArrowUp on the first one back to the field. There is no Orca command for it: a new command makes every user approve the update again, and it could not open the panel anyway.
- View options (the icon beside the lens) holds "Show remote branches", on by default and kept in `localStorage`. Off, remote badges and the `· origin` suffix are not drawn (menus still get the remote names) and the graph reloads with `remotes: false`.
- Right-click on a row opens the commit's menu, on a badge that ref's menu; it never changes the selection or the details. Before an action that changes the worktree, the panel re-reads status and `agents.list` and puts uncommitted changes or a working agent in the confirm dialog. Dialogs preview the git command through the same `buildArgs` the worker runs.
- Paging is triggered by scroll. Refresh reloads `max(PAGE, loaded)` from the top, in requests of at most `MAX_PAGE` (the worker's `MAX_LIMIT`, 1000) that it joins before drawing once, and a `seq` counter discards stale answers.
- The header's repository name is a button (`#switch-repo`): its menu lists `repo.list` and ends with "Follow the focused workspace", which drops the pick. Under the header, the toolbar row has labelled Fetch, Pull, Push and Stash buttons with count badges.
- The picked repo (from that menu or from the ambiguous-repo picker) is pinned in `localStorage`, keyed by every current terminal id (unique per workspace), and propagated to new terminals on each pinned load. Atoms with `persist: 'workspace'` exist only for components panels.

**Layout** (`src/layout.ts`, pure, shared by panel and tests): one pass over topo-ordered commits, keeping `lanes[]` (the hash each lane is heading to).
- A commit takes the first lane expecting it, or a free lane. Other lanes expecting it converge and are freed.
- The first parent always continues the commit's lane and colour. Other parents reuse a lane already heading there, or open one.
- A merge's edge to a non-first parent more than `LONG_EDGE` (50) rows away is cut into two one-row stubs with arrowheads (`cut: 'out' | 'in'`) that hold no lane in between. Otherwise a run of merges pulling in far commits (e.g. `develop` → `uat` many times) grows a staircase of lanes thousands of rows tall. First-parent edges are never cut.
- Edges whose parent isn't loaded end at `toRow = rows`. `edgePath` turns an edge into SVG: bend into the lane, run straight, bend into the parent. With a `bend` limit each bend stays one row tall, so lanes run straight through an expanded row.

**Diff** (`src/diff.ts`, pure, shared by panel and tests): one file's `git diff` laid out for display.
- `parsePatch` reads the hunks; a hunk's length comes from its header, so a removed line that reads `--- a/x` stays content.
- `splitRows` lays them out side by side: inside a hunk a run of removed lines and the run of added ones after it pair up row by row. `unifiedLines` turns those rows into one column, each change's removed lines before its added ones, each carrying its pair.
- `wordDiff` marks what changed inside a modified line (shared start and end stay plain). `onlySide` tells an added or deleted file, `changeRuns` and `lineRuns` where the changes are, for an overview.
- Code is coloured by `src/highlight.ts` (pure, tested): a small scanner written for Finline, with no dependencies. It works a line at a time and carries a `LineState` (open block comment, multi-line string, open tag) to the file's next line; `languageOf` picks the language from the file name, and `mergeSegments` lays the syntax tokens over `wordDiff`'s changed parts. A new language is an entry in `SPECS` plus its extensions, with a test.

## Gotchas

- `plugin.request` input is strict JSON: a key whose value is `undefined` fails with `invalid_params`, so omit the key.
- In the frame, CSS `display` overrides the `hidden` attribute unless there's a global `[hidden] { display: none !important }` (already in `style.css`).
- `orca plugin shot --act` only works with Orca's window hidden or minimized. Otherwise ask the user to click. A shot can catch the panel mid-load, so re-shoot after a short wait.
- Panel response cap is 1 MiB (worker `MAX_LIMIT` is 1000 commits), input 64 KiB, and posts are rate-limited.

## Releasing

The catalog lists from `main`, using the version tag and the `orca-plugin` GitHub topic. Work happens on `develop`.
1. Bump `version` in `orca-plugin.json` and run `orca plugin validate .`.
2. Fast-forward `main` to `develop` and push.
3. Run `git tag -a vX.Y.Z -m vX.Y.Z` and push the tag.

The listing at `onorca.dev/plugins/dennib/finline` updates after the indexer runs (every ~30 min). Catalog images (`icon`, `cover`, `screenshots` in `assets/`) have size limits in `plugin-manifest.md`. `assets/icon.svg` is the icon's source.

## Constraints

- Don't copy code from the VS Code "Git Graph" extension (mhutchie). Its license isn't MIT. Reimplement from scratch and don't use "Git Graph" as a name.
- MIT-licensed. Orca's listing policy forbids paywalls or license keys in listed plugins.
- The worker writes to the repository only through `git.run`. A new git action goes into `GitAction` and `buildArgs` with a test, never as arguments assembled in the panel.

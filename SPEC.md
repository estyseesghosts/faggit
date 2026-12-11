# gitshelf — Specification

A local, read-only, browser-based Git repository explorer. Point it at a
directory (e.g. `~/workdir`) and browse every Git repository inside it with a
GitHub/GitLab-style layout: a repository list like a profile/org page, and
per-repo Code, Commits, Branches, Tags and Insights views — all sourced only
from local repositories on disk, with the real on-disk path of every item always
one click away.

Status: draft v1 · Target: Linux · Runtime: Bun + TypeScript

[TOC]

---

## 0. How to use this document

- **§1–3** define scope: what we build, what we don't, and hard constraints.
- **§4–7** define architecture, read-only enforcement, security, discovery.
- **§8–10** define cross-cutting features: paths, remotes, the `:worktree`
  pseudo-ref.
- **§11** defines every page with acceptance criteria.
- **§12–15** cover client, styling, caching and performance.
- **§16–18** are testing, deliverables and the explicit avoid list.
- **§19** is the milestone order. Build in that order; each milestone ends
  green.

Words: **MUST** = required for done. **SHOULD** = expected unless there's a
written reason. **MAY** = optional.

---

## 1. What we are building

A single Bun process that:

1. Discovers Git repositories under a root directory, including bare repos,
   linked worktrees, submodules and repos nested inside other repos, and groups
   related ones together.
2. Serves server-rendered HTML pages on `127.0.0.1` that mirror the familiar
   GitHub layout:
   - Home: repository list with descriptions, language, license, remotes,
     activity sparklines, filters, sorting, search, contribution heatmap.
   - Repo home: ref selector, latest-commit bar, file table with
     last-commit-per-entry, README, About sidebar.
   - Tree / file / raw / blame views.
   - Commit history (grouped by day, filterable), commit graph, commit detail
     with full diff.
   - Compare, branches, tags, stashes, worktrees, reflog, submodules, nested
     repos, working-tree status, internals.
   - Repo search (`git grep`), file finder, global search, global activity feed.
   - Insights: languages, contributors, activity, code frequency.
3. Shows **where everything lives on disk**: absolute paths for repos, git dirs,
   files, refs, objects, worktrees and submodules, each copyable.
4. Indicates **remotes**: host badge, web deep links, upstream ahead/behind,
   last fetch time.
5. Offers a **`:worktree` pseudo-ref** that browses the files as they currently
   exist on disk, including uncommitted and untracked changes.
6. Never modifies anything inside any repository.

## 2. What we are NOT building

- **No writes of any kind** to repositories: no commit, checkout, fetch, pull,
  push, gc, prune, stash, reset, config edits, index refresh, hook execution, or
  lock files.
- **No network access** by the server or the pages: no fetching remotes, no
  Gravatar, no CDN assets, no telemetry, no update checks.
- **No non-loopback serving.** No `--host` option, no auth system, no TLS, no
  LAN/remote mode.
- **No GitHub-only social features**: issues, pull requests, reviews,
  actions/CI, stars, watchers, forks counts, discussions, wikis, projects,
  packages, notifications, user accounts.
- **No editing UI**: no web editor, no "create file", no branch creation, no
  merge buttons.
- **No server-side syntax highlighting** (highlighting is in the browser —
  §12.3).
- **No SPA framework** (React/Vue/Svelte/etc.), no client router, no bundler
  pipeline beyond `Bun.build` of one client file at startup.
- **No database.** In-memory caches plus an optional JSON warm cache outside
  repos.
- **No libgit2 / isomorphic-git / nodegit.** The git CLI is the only git
  implementation.
- **No Windows/macOS support work.** Linux only; don't add platform branches.
- **No GitHub branding**: no GitHub logos, names in the UI, or copied
  stylesheets/assets. Layout similarity only.
- **No plugin system, theming engine, i18n, or settings UI** in v1.
  Configuration is CLI flags + an optional config file.

---

## 3. Hard constraints

| Constraint | Value |
|---|---|
| Runtime | Bun ≥ 1.2 (uses `Bun.serve` routes, `Bun.spawn`, `Bun.file`, `Bun.build`) |
| Git | ≥ 2.44 (required: `GIT_NO_LAZY_FETCH`; also uses `check-attr --source`, `cat-file --batch-command`). Check at startup; exit with a clear message if older. |
| OS | Linux |
| Bind address | `127.0.0.1` only. Hard-coded. |
| Language | TypeScript, strict mode, no `any` in exported types |
| Runtime deps (server) | `marked` only |
| Runtime deps (client, vendored & served locally) | `highlight.js` (common languages build) |
| Optional dep | `@primer/octicons` (MIT) for icons; otherwise a small hand-made SVG sprite |
| Build step | None for the server (Bun runs TS). Client `app.ts` is built in memory at startup via `Bun.build`. |
| Total client JS | Target ≤ 600 lines of our own code (excluding highlight.js) |

---

## 4. Architecture

```text
gitshelf/
  package.json
  README.md
  SPEC.md
  src/
    main.ts                 arg parsing, version checks, startup, Bun.serve
    config.ts               config loading + defaults + validation
    http/
      router.ts             path parsing, repo-id/ref/path resolution, dispatch
      security.ts           Host check, method guard, headers, CSP
      respond.ts            html/json/raw/stream helpers, ETag, errors
    git/
      exec.ts               THE ONLY place that spawns git (allowlist, env, flags, limits)
      catfile.ts            per-repo persistent `cat-file --batch-command` pool
      discover.ts           filesystem scan + classification + grouping
      repo.ts               Repo model, fingerprint, gitdir/worktree resolution
      refs.ts               for-each-ref, default branch, ref resolution, ahead/behind
      log.ts                commit listing, graph data, last-commit-per-entry
      tree.ts               ls-tree, worktree listing
      blob.ts               blob read, binary/LFS detection, disk-state comparison
      blame.ts              blame --porcelain parsing
      diff.ts               diff/diff-tree parsing into structured hunks
      status.ts             status --porcelain=v2 parsing
      remotes.ts            parse, redact, web-URL mapping
      meta.ts               description, license, topics, HEAD state, flags
      stats.ts              languages, contributors, activity, sparklines, frequency
      grep.ts               git grep parsing
    fs/
      worktree.ts           safe on-disk reads for :worktree (containment checks)
    cache.ts                LRU + fingerprint cache + optional disk warm cache
    render/
      html.ts               escaping tagged template `html```, raw() escape hatch, layout
      markdown.ts           marked config, link/image rewriting
      time.ts               relative/absolute time formatting
      languages.json        extension/filename → {name, color} (linguist subset)
      components/           PathBar, CopyButton, RefSelector, FileTable, Breadcrumbs,
                            CommitRow, CommitGroup, DiffFile, DiffView, BlameView,
                            CodeView, Graph, Sparkline, Heatmap, LanguageBar,
                            RemoteBadge, StatusBadge, Tabs, Sidebar, Banner, Pager
      pages/                one module per page (§11)
    public/
      app.ts                client behaviour (§12)
      app.css               all styles (§13)
      icons.svg             sprite (if not using octicons)
  test/
    fixtures/build.sh       builds fixture repos into $TMPDIR (§16)
    *.test.ts
```

### 4.1 Request flow

`Bun.serve` → `security.ts` (Host + method checks) → `router.ts` (parse URL →
`{repo, view, ref, path}`) → page module (calls `git/*`, gets typed data) →
components (HTML strings) → `respond.ts`.

Page modules MUST NOT spawn processes or touch the filesystem directly; they
call `git/*` and `fs/*` only.

### 4.2 Rendering

- `html` tagged template auto-escapes every interpolation. The only unescaped
  path is `raw()`, used for: rendered markdown, our own component output, and
  SVG sprite references.
- Every page is complete and useful without JavaScript. JS only enhances (§12).
- Slow sections (last-commit-per-entry, branches-containing, insights charts,
  code frequency) are rendered as placeholders with `data-frag="/_/frag/..."`
  and loaded by the client. Without JS they show a "Load" link to the fragment
  URL.

---

## 5. Read-only enforcement

This is the most important non-functional requirement. It is enforced in code
and verified by tests.

### 5.1 `git/exec.ts` and `jj/exec.ts` are the only process spawners

- `Bun.spawn` with an argv array. Never a shell. Never string interpolation into
  a command.
- **Subcommand allowlist** (first non-option argument). Anything else throws
  `ReadOnlyViolation` before spawning:

  `log, show, cat-file, ls-tree, ls-files, for-each-ref, rev-parse, rev-list,
  merge-base, blame, diff, diff-tree, grep, status, archive, shortlog,
  count-objects, check-attr, hash-object, describe, name-rev, var, version`

  plus these exact sub-forms only: `worktree list`, `config --get`, `config
  --get-regexp`, `config --list`, `format-patch --stdout` (rejected unless
  `--stdout` is present; `-o`/`--output-directory` always rejected).
- **Per-subcommand flag denylist**: `hash-object` rejects `-w`/`--stdin-paths`
  with `-w`; `config` rejects anything but the get/list forms;
  `diff`/`log`/`show` reject `--output`; `archive` rejects `--output`/`-o` and
  `--remote`.
- **Global prefix on every call**:
  ```shell
  git --no-optional-locks
      -c core.fsmonitor=false
      -c core.untrackedCache=false
      -c gc.auto=0
      -c maintenance.auto=false
      -c core.quotepath=off
      -c color.ui=false
      -c log.showSignature=false
  ```
- **Environment** (start from a minimal env, not `process.env`): `PATH`, `HOME`,
  `LANG=C.UTF-8`, plus
  `GIT_OPTIONAL_LOCKS=0`, `GIT_NO_LAZY_FETCH=1`, `GIT_TERMINAL_PROMPT=0`,
  `GIT_PAGER=cat`, `GIT_ASKPASS=/bin/false`, `SSH_ASKPASS=/bin/false`,
  `GIT_SSH_COMMAND=/bin/false`.
- **Always-on flags**: `diff`, `diff-tree`, `log`, `show`, `blame` get
  `--no-ext-diff --no-textconv`; `hash-object` gets `--no-filters`; `grep` gets
  `--no-textconv`; `status` gets `--porcelain=v2 -z`.
- **User input separation**: refs/revisions are validated with `rev-parse
  --verify --end-of-options <x>^{commit}` (or `^{object}`) before use; pathspecs
  always follow `--`; patterns for grep use `-e`.
- **Repo targeting**: always `--git-dir=<abs> --work-tree=<abs>` (or `--git-dir`
  only for bare). Never rely on cwd discovery.
- **Limits**: per-call timeout (default 10 s, `SIGKILL` after), max stdout bytes
  (default 64 MiB, streamed calls exempt but must be consumed incrementally),
  global concurrency semaphore (default 8), per-repo concurrency 4.
- **Errors** surface as typed results (`{ok:false, code, stderr}`), never thrown
  raw to the page.

**jj (Jujutsu) metadata** goes through `src/jj/exec.ts` under the same regime:

- **Global args on every call**: `--ignore-working-copy --no-pager
  --color=never --quiet -R <workspace root>`. `--ignore-working-copy` is
  mandatory: without it even `jj log` snapshots the working copy and writes the
  operation log and `@`, violating read-only.
- **Allowlist of read-only forms only**: `log`, `show`, `diff`, `status`,
  `file list|show|annotate|search`, `bookmark list`, `tag list`,
  `op log|show|diff`, `workspace list|root`, `git remote list`, `git root`,
  `config list|get`, `evolog`, `interdiff`, `root`, `version`, `help`.
  Rejects `--config`, `--ignore-immutable`, interactive/tool/editor flags and
  caller-supplied `-R`.
- **Environment**: the same minimal env as git, plus `JJ_EDITOR=true`.
- **Limits**: same output caps, timeout and concurrency semaphore as git.
- A missing `jj` binary degrades to the plain git view of the repository.

### 5.2 Direct filesystem access

Allowed, read-only: `.git/HEAD`, `.git/FETCH_HEAD` (mtime), `.git/description`,
`.git/shallow`, `.git/MERGE_HEAD`, `.git/rebase-merge/`, `.git/rebase-apply/`,
`.git/CHERRY_PICK_HEAD`, `.git/REVERT_HEAD`, `.git/BISECT_LOG`,
`.git/objects/xx/yyyy` (existence only), `.git/objects/pack/` (listing/sizes),
`.git/lfs/objects/` (reads), `.git/hooks/` (listing only), `.git/info/exclude`,
for jj repos `.jj/repo/store/{type,git_target}`, `.jj/repo/op_heads/heads/`
(listing), `.jj/repo` (file contents in secondary workspaces) and
`.jj/working_copy/checkout` (mtime), and worktree files for `:worktree` (§10).

All fs access goes through `fs/worktree.ts` or `git/repo.ts` helpers that only
open files read-only (`Bun.file`,
`fs.promises.readdir/stat/lstat/readlink/realpath`). No `write*`, `mkdir`, `rm`,
`rename`, `utimes`, `chmod` anywhere under `src/` except the optional warm cache
writer in `cache.ts`, which MUST refuse any path not under the cache dir.

### 5.3 HTTP

Only `GET` and `HEAD`, with one exception: `POST /_/rescan` refreshes
in-memory discovery state. Everything else → `405`. No `GET`/`HEAD`
endpoint performs a side effect.

### 5.4 Verification (MUST pass)

`test/routes.test.ts`:
1. Build fixtures.
2. Snapshot: for every fixture repo, record `find <repo> -printf '%p %T@ %s\n'`
   (includes `.git`).
3. Crawl: from seed URLs (home, global search/activity, per-repo
   tree/commits/branches/tags/status/about/insights/`:worktree` pages,
   plus alpha blob/blame/raw/compare/archive/search), follow same-host
   links to depth 2. The crawl is capped at 400 fetches, skips fetch
   errors, non-200 responses and non-HTML bodies, and asserts only that
   more than 20 URLs were visited.
4. Re-snapshot. Diff MUST be empty.
5. Static check: walk `src/` and fail if `Bun.spawn` appears outside
   `git/exec.ts`, or if `Bun.write`/`writeFile(`/`mkdir(`/`utimes`/
   `chmod(` appear outside `cache.ts`.

---

## 6. Security

- **Bind** `127.0.0.1` only (hard-coded; no flag).
- **Host header allowlist**: `127.0.0.1:<port>`, `localhost:<port>`. Anything
  else → `421`. (Prevents DNS-rebinding access from websites.)
- **`Sec-Fetch-Site`**: if present and `cross-site`, return `403` for all routes
  (blocks cross-site embedding/probing).
- **Headers on every response**: `X-Content-Type-Options: nosniff`,
  `Referrer-Policy: no-referrer`, `X-Frame-Options: DENY`,
  `Cross-Origin-Resource-Policy: same-origin`.
- **CSP on HTML pages**: `default-src 'none'; script-src 'self'; style-src
  'self'; img-src 'self' data:; font-src 'self'; connect-src 'self'; frame-src
  'self'; object-src 'none'; base-uri 'none'; form-action 'self';
  frame-ancestors 'none'`. No inline scripts or styles in our own markup (data
  goes in `data-*` attributes or `<script type="application/json">` blocks,
  which CSP doesn't execute).
- **Markdown**: rendered with `marked`; raw HTML in markdown is allowed through
  but neutralized by CSP. Additionally strip `<script>`, `<iframe>`, `<object>`,
  `<embed>`, `<form>`, `on*=` attributes and `javascript:` URLs in a post-pass
  (defence in depth).
- **Raw endpoint**: `Content-Security-Policy: sandbox; default-src 'none';
  img-src 'self' data:; style-src 'unsafe-inline'`. Content type: known images
  (`png jpg jpeg gif webp avif ico bmp`) → their type; `svg` → `image/svg+xml`
  (sandboxed); `pdf` → `application/pdf`; everything else → `text/plain;
  charset=utf-8` (never `text/html`). `?download=1` adds `Content-Disposition:
  attachment`.
- **Credential redaction**: any URL (remote config, submodule URL, FETCH_HEAD
  content, config view) has userinfo replaced (`https://***@host/...`).
  `.git/config` view also masks values of keys matching
  `/(token|password|secret|auth|credential)/i` and `http.*.extraheader`.
- **Path containment** for `:worktree`: see §10.4.
- **Resource limits**: response size caps (§15), git timeouts (§5.1), grep
  result caps, archive streaming without buffering.

---

## 7. Discovery and grouping

### 7.1 Scan

- Root from `--root` (default `~/workdir`), resolved with `realpath`.
- Walk directories breadth-first to `--depth` (default 6), using `readdir` with
  `withFileTypes`.
- Skip directory names in the ignore set (configurable; default: `node_modules
  .cache .venv venv __pycache__ target dist build .next .nuxt .gradle .m2
  .terraform vendor/bundle`). Skip anything matching `--ignore` globs.
- Follow directory symlinks only if their realpath is inside root; track visited
  realpaths to prevent loops.
- **Do continue descending into repositories** (to find nested repos), but skip
  each repo's `.git` and `.jj` directories.
- Classify each hit:
  | Kind | Detection |
  |---|---|
  | `normal` | `<dir>/.git` is a directory |
  | `worktree` | `<dir>/.git` is a file `gitdir: …/worktrees/<name>`; main repo = commondir |
  | `submodule` | `<dir>/.git` is a file pointing into a parent's `.git/modules/…`, or path listed in parent's `.gitmodules` |
  | `bare` | dir contains `HEAD`, `objects/`, `refs/` and `git rev-parse --is-bare-repository` = true |
- Resolve for each: `worktreePath` (null for bare), `gitDir` (`rev-parse
  --absolute-git-dir`), `commonDir` (`rev-parse --git-common-dir`, absolutized).

### 7.2 Repo identity and URLs

- **Repo id** = worktree path (or bare git dir) relative to root, using `/`.
  e.g. `clients/acme/api`.
- A path segment equal to `-` is not allowed in a repo id (it's the URL
  separator). Such repos are listed with a warning and are browsable via
  `/_/repo?path=<abs>` → redirect to an escaped id (`%2D`).
- Ids are stable across rescans as long as the path is unchanged.

### 7.3 Grouping (MUST)

Groups are trees, built after the scan:

- **Nested repos**: a repo whose worktree is inside another repo's worktree (and
  isn't that repo's submodule or worktree) is a **child** of the nearest
  enclosing repo. Nesting can be multiple levels.
- **Submodules**: children of their superproject (tagged `submodule`).
- **Linked worktrees**: children of their main repo (tagged `worktree`), even if
  located elsewhere under root. Worktrees outside root are still shown on the
  main repo's Worktrees tab (from `worktree list`) but not as list rows.
- **Top-level groups**: a repo with no enclosing repo is a group root.

Presentation:
- Home list shows group roots as rows; a row with children shows a disclosure
  control "N nested · M submodules · K worktrees" and expands to indented child
  rows. Filters/search match children too; a matching child expands its parent.
- Repo pages show a **"Related repositories"** panel in the sidebar (parent,
  children by kind) and a dedicated **Nested** tab when children exist.
- In tree views of the parent, a directory that is a nested repo root shows a
  `repo` badge and a link to that repo (and its contents are still listed as
  whatever the parent's git state says — usually untracked/ignored in
  `:worktree`, absent in commits).

### 7.4 Rescan

- At startup (blocking, with progress logged), then every `--rescan-interval`
  (default 60 s) in the background.
- `fs.watch` (non-recursive) on root and its immediate subdirectories triggers a
  debounced rescan (2 s).
- "Rescan" button on Home → `POST /_/rescan` (form) → redirect back.
  POST is the one state-changing exception (§5.3, §6): it only
  refreshes in-memory state, so it must not ride on `GET`.

### 7.5 Jujutsu (jj) repositories

A jj repository is also a Git repository (its commit store is Git-backed), so
it is browsed with the same object layer; jj adds a metadata layer on top.
Detection is on-disk and spawns no jj process:

- A directory containing `.jj` is a jj repo (never descend into `.jj`).
- `.jj/repo` is a directory in the main workspace and a *file* containing a
  path relative to `.jj` in secondary workspaces (`jj workspace add`); resolve
  it like a `.git` file.
- `<repoDir>/store/type` must be `git` (Git-backed store) for jj support;
  other backends fall back to plain Git classification.
- The backing Git dir is `<repoDir>/store/git_target`, resolved relative to
  `<repoDir>/store` (colocated repos point at `<workspace>/.git`; a
  non-colocated repo has no `.git` in the workspace). `colocated` = the backing
  Git dir is the workspace's own `.git`.
- `worktreePath` is the workspace root; one repo entry per workspace - never a
  duplicate entry for both `.jj` and `.git`.
- Workspaces sharing a `repoDir` group like worktrees: the main workspace
  (where `.jj/repo` is a directory) is the parent; the others are children with
  relation `workspace`.
- The fingerprint additionally hashes the operation ids in
  `.jj/repo/op_heads/heads/` and the mtime of `.jj/working_copy/checkout`, so
  jj-only operations invalidate cached metadata.

---

## 8. Real on-disk paths (paramount)

### 8.1 PathBar component (MUST appear on every repo-scoped page)

A strip under the page header showing the relevant absolute path(s). Each item:
label, path displayed with `$HOME` shortened to `~`, copy button that copies the
**full absolute path**.

| Page | Items |
|---|---|
| Repo home / any repo tab | Worktree path · Git dir · Common dir (only if ≠ git dir) |
| Tree | `<worktree>/<dir>` + disk-state badge |
| Blob / blame / file history | `<worktree>/<file>` + disk-state badge · object id · object location |
| Commit | Worktree path · `git -C <worktree> show <sha>` (copyable command) |
| Branch/tag rows | Ref storage: `<gitdir>/refs/heads/<name>` if loose file exists, else `packed-refs` |
| Stash | `git -C <worktree> stash show -p stash@{n}` |
| Worktrees tab | Each worktree's absolute path (copy), plus its gitdir |
| Submodules / Nested | Each child's absolute path (copy) + link |
| Bare repo | Git dir only; file pages show "Not checked out (bare repository)" instead of a disk path |

### 8.2 Disk-state badge

For a path `p` at ref `r`:

- If `r` is `:worktree` → state from `status`: `clean`, `modified`, `staged`,
  `staged+modified`, `untracked`, `ignored`, `deleted (still in HEAD)`,
  `conflicted`.
- If `r` resolves to the same commit as HEAD and the repo has a worktree → same
  `status` states, labelled "on disk".
- Otherwise → compare: if `<worktree>/p` doesn't exist → `not on disk`; if it's
  a file, `hash-object --no-filters <abs>` vs blob id → `identical on disk` /
  `differs on disk`; directory → `exists on disk`.
- Bare → no badge.

Badges link to the `:worktree` view of the same path when the file exists on
disk.

### 8.3 Object location

For a blob/tree/commit id `o`: if `<commonDir>/objects/<o[0:2]>/<o[2:]>` exists
→ "loose: `<that path>`" (copyable); else → "packed". Don't open pack indexes.

### 8.4 Line-level paths

When lines are selected in a code/blame view, the copy menu offers:
1. Absolute path with line: `/abs/file.ts:42` or `/abs/file.ts:42-60`
2. Page permalink (pinned to commit sha)
3. Remote web URL with line anchor (if mappable, §9)
4. Editor URL (if `--editor-url` configured, e.g. `vscode://file{path}:{line}`)
   — rendered as a plain link.

### 8.5 Keyboard

`p` copies the absolute disk path of the current item. `y` replaces the URL with
the sha-pinned permalink (as on GitHub). `Shift+P` copies the repo worktree
path.

### 8.6 Clipboard

Use `navigator.clipboard.writeText` (localhost is a secure context). Fallback to
hidden `<textarea>` + `document.execCommand('copy')`. Show a transient "Copied"
tooltip.

---

## 9. Remotes

### 9.1 Data

From `config --get-regexp '^remote\..*\.(url|pushurl|fetch)$'` and
`branch.*.remote/merge`:

- Per remote: name, fetch URL, push URL(s) (if different), redacted.
- Per local branch: upstream (`refs/remotes/<r>/<b>`), ahead/behind via
  `rev-list --left-right --count <upstream>...<branch>` (local refs only; no
  fetch).
- Last fetch: mtime of `<gitDir>/FETCH_HEAD` (absent → "never fetched").
- Remote default branch: `refs/remotes/<r>/HEAD` if present.

### 9.2 Web URL mapping

Normalize `ssh://`, scp-style `git@host:owner/repo.git`, `https://`, `git://` →
`{host, path}`. Built-in templates:

| Host type | Detect | file (line range) | commit | tree/branch | compare |
|---|---|---|---|---|---|
| github | `github.com` | `/blob/{sha}/{path}#L{a}-L{b}` | `/commit/{sha}` | `/tree/{ref}` | `/compare/{a}...{b}` |
| gitlab | `gitlab.com` or configured | `/-/blob/{sha}/{path}#L{a}-{b}` | `/-/commit/{sha}` | `/-/tree/{ref}` | `/-/compare/{a}...{b}` |
| bitbucket | `bitbucket.org` | `/src/{sha}/{path}#lines-{a}:{b}` | `/commits/{sha}` | `/src/{ref}` | — |
| gitea/forgejo | `codeberg.org` or configured | `/src/commit/{sha}/{path}#L{a}-L{b}` | `/commit/{sha}` | `/src/branch/{ref}` | `/compare/{a}...{b}` |
| sourcehut | `git.sr.ht` | `/tree/{sha}/item/{path}#L{a}` | `/commit/{sha}` | `/tree/{ref}` | — |
| azure | `dev.azure.com`, `ssh.dev.azure.com` | `?path=/{path}&version=GC{sha}&line={a}` | `/commit/{sha}` | `?version=GB{ref}` | — |

Config `hosts` maps custom hostnames to a type (e.g. `"git.corp.example":
"gitlab"`). Unknown hosts → no web links, URL still shown.

### 9.3 Commit availability on remote

Only emit commit/file deep links for a sha that is an ancestor of (or equal to)
some `refs/remotes/<that remote>/*` tip (`for-each-ref --contains <sha>
refs/remotes/<r>` — lazily, cached by sha). Otherwise show "not pushed to
<remote>" (greyed).

### 9.4 Display

- Home row: RemoteBadge per remote (`github · owner/repo`, max 2 + "+N"), or
  `local only`.
- Repo sidebar: Remotes section — each remote with URLs, web link, last fetch;
  current branch upstream with ahead/behind bar.
- Branches page: upstream column.
- "View on <host>" button on file, commit, branch, tag, compare pages when
  mappable.

---

## 10. The `:worktree` pseudo-ref

### 10.1 Name

URL token **`:worktree`** (colon is illegal in git ref names, so it can't
collide). Display label: **Working tree**. Appears at the top of the ref
selector for non-bare repos, with a dirty indicator if `status` is non-empty.

### 10.2 Semantics

- Tree listing of `:worktree/<dir>` = union of:
  - tracked paths (`ls-files -z --cached -- <dir>`), minus none (deleted-on-disk
    tracked files are still listed, struck through, state `deleted`),
  - untracked, non-ignored (`ls-files -z --others --exclude-standard -- <dir>`),
  - if `?ignored=1`: ignored files (`ls-files -z --others --ignored
    --exclude-standard --directory -- <dir>`), shown dimmed.
  - Collapsed to direct children of `<dir>`; directories derived from paths.
    Nested repo roots shown as `repo` badge entries (never descend through git
    into them; link to that repo).
- Each entry: name, size (from `lstat`), mtime (shown instead of "last commit"
  column; last-commit column still loads lazily for tracked files), state badge.
- File view reads from disk (§10.4) and renders like a blob view, plus a
  **"Changes vs HEAD"** toggle showing `git diff HEAD -- <path>` (or "new file"
  for untracked).
- Blame on `:worktree` uses `git blame --porcelain -- <path>` without a rev
  (uncommitted lines appear as "Not committed yet").
- History link from a `:worktree` file → `/-/commits/HEAD/<path>`.
- Raw on `:worktree` serves disk bytes with the same raw headers.
- Commits/compare/branches pages don't accept `:worktree`; compare MAY accept
  `HEAD...:worktree` as an alias for the Status page.
- File finder on `:worktree` lists tracked + untracked (not ignored).
- Code search on `:worktree` uses `git grep --untracked` (no rev).

### 10.3 Status page

`/<repo>/-/status` — sections Staged (`diff --cached`), Unstaged (`diff`),
Untracked (list, each viewable), Conflicted; operation-in-progress banner;
rendered with the standard DiffView. This is the `:worktree` counterpart of a
commit page.

### 10.4 Containment rules (MUST)

For any `:worktree` path request:
1. Reject paths containing NUL, empty segments, `.` or `..` segments, or
   starting with `/`.
2. Reject any path whose first segment is `.git` or that resolves inside
   `gitDir`.
3. `lstat` each segment from the worktree root. If a segment is a symlink: for
   the final segment, show it as a symlink (target text via `readlink`, link to
   target only if its realpath is inside the worktree); for intermediate
   segments, follow only if realpath stays inside the worktree, else `404` with
   an explanation.
4. Final `realpath` must have the worktree realpath as a prefix.
5. Only regular files are read; FIFOs, sockets, devices → shown as type, never
   opened.
6. Read at most `maxBlobBytes` (§15); larger → truncated view + raw download
   (streamed).

---

## 11. Pages

Common chrome for all repo pages, in three bands (HIG-derived layout principles,
§13): (1) app frame — top bar (app name → Home, global search box, theme/help);
(2) one repo frame block sharing the content column's edges — repo header
(breadcrumb of the repo id with each ancestor directory segment linking to a
filtered Home; kind badges: `bare`, `worktree`, `submodule`, `nested`,
`shallow`, `partial`, `LFS`; RemoteBadges), tab bar, then the PathBar as a
single muted line inside the same block (rendered once, on every repo page); (3)
the page pane itself. Tabs: primary **Code · Commits · Branches · Tags ·
Insights** left-aligned, secondary **Status · Stashes · Worktrees · Nested ·
Reflog · Search · About** right-aligned as one group (tabs with zero items
remain visible but omit the count badge, except Nested/Worktrees which hide when
empty), nonzero counts in badges. Each pane carries one toolbar directly above the content it
controls (controls grouped with whitespace, groups separated by a rule, one
control size per bar) and, where it has paging or meta text, a bottom bar (meta
text left, pager/actions right).

Every page MUST render meaningful empty/error states (empty repo, unborn branch,
missing object in partial clone, timeout).

### 11.1 Home — `/`

- Header: "N repositories" in root `<root path + copy>`, Rescan button, last
  scan time.
- Contribution heatmap (52 weeks × 7 days) of commits authored by `git config
  --global user.email` (and any `--me` emails) across all repos, with per-day
  tooltip and click → `/_/activity?date=`. One bounded `git log --all`
  walk per repo yields both the heatmap and the Mine count; the result is
  cached per repo by fingerprint (and persisted, §14). When a repo's activity
  is not cached yet the page renders immediately and the heatmap and Mine
  count load lazily from `/_/frag/homeactivity` (`?part=count` for the
  number), so the page never blocks on a history sweep.
- Sidebar filters as a window-local source list with section titles and counts:
  **Scope** (All · Mine · Has remote · Local only), **State** (Dirty ·
  Ahead/behind upstream · Bare · Shallow · Archived; matched by `--archived`
  globs from config, no marker files, since we never write into repos),
  **Structure** (Has nested · Has submodules · Has worktrees). The Filters
  toggle in the toolbar hides/shows this pane (persisted, §11.3).
- Toolbar: labelled fields — Search (name, id, description, topics, remote URL),
  Sort (Last committed ▾ / Name / Commit count / Disk size / Recently fetched),
  View (list / compact / grouped by folder) — then the Filters pane toggle, then
  Apply at the right end.
- Rows (list view) are columns with a header row and a fixed column contract
  (Repository · Details · Path · Activity), so the Details column never
  collapses under a long path. Each row's content:
  - Name (link), `/ id`, kind badges, RemoteBadges or `local only`
  - Description, clamped to two lines
  - Topics (chips)
  - Details as short meta lines: Language dot + name · License; branch count ·
    tag count; dirty indicator (`● 3 changed`) · ahead/behind (`↑2 ↓5`);
    "Updated N ago" (latest committer date across local branches)
  - Path (shortened, ellipsized with the full path in a tooltip, copy button)
  - Sparkline (commits/week, 52 weeks, all refs), right-aligned, top-aligned
  - Child repositories follow their parent as indented rows (no inert
    disclosure toggles)
- Compact view: the same table with a header row (Repository · Language ·
  Updated · Path), one line per repo: name, language, updated, path.
- Grouped-by-folder view: collapsible directory tree of root with repos as
  leaves.
- Summaries load progressively: rows render immediately with names/paths;
  expensive fields fill from cache or via fragments.

**Derived fields**
- Description: `.git/description` unless it starts with `Unnamed repository`;
  else `package.json.description`, `Cargo.toml [package].description`,
  `pyproject.toml [project].description`, `composer.json`, `*.gemspec` summary
  (regex), `go.mod` (none); else first non-heading, non-badge paragraph of
  README (≤ 200 chars). Read from HEAD tree, not disk.
- Topics: `keywords` from the same manifests.
- License: SPDX from manifest `license` field, else
  LICENSE/LICENCE/COPYING(.md|.txt) matched against phrase fingerprints for MIT,
  Apache-2.0, GPL-2.0, GPL-3.0, LGPL-2.1, LGPL-3.0, AGPL-3.0, BSD-2-Clause,
  BSD-3-Clause, MPL-2.0, ISC, Unlicense, CC0-1.0, else "Other".
- Primary language: §11.15.

### 11.2 Repo home — `/<repo>`

Equivalent to `/<repo>/-/tree/<default ref>/`, plus:

- Default ref: the checked-out branch (HEAD) for non-bare; for bare, remote HEAD
  / `init.defaultBranch` / `main` / `master` / first branch.
- Ref bar (one pane toolbar, grouped): RefSelector · "N branches" link · "N
  tags" link | Go to file (`t`) · **Code** dropdown: copy local path, copy
  `file://` clone URL (`git clone <abs path>`), remote clone URLs (redacted),
  download `.tar.gz` / `.zip` | Files and Inspector pane toggles (§11.3),
  ignored-files toggle at the right end in `:worktree`.
- Banners (as applicable): empty repository (show remotes + paths + "no commits
  yet"), unborn branch, detached HEAD at `<sha>`,
  merge/rebase/cherry-pick/revert/bisect in progress, shallow history, partial
  clone, uncommitted changes (`N files changed — view status` → `/-/status`,
  `browse working tree` → `:worktree`).
- Latest commit bar: avatar, author, subject (link), `…` to expand body,
  signature badge, short sha, relative time, history link with total count
  (`rev-list --count`). Rendered as a separator-led pane lead, not a bordered
  box.
- FileTable (§11.3).
- Documents: separator-led sections for README / LICENSE / CONTRIBUTING /
  CODE_OF_CONDUCT / SECURITY / CHANGELOG when present in the directory
  (case-insensitive, any of `.md .markdown .rst .txt` or none), stacked so they
  remain readable without JavaScript; outline button listing headings per
  document. `.rst`/`.txt` render as preformatted text.
- Inspector (consistent, collapsible; at the tree root it is the third pane
  column, in subdirectories it becomes a separator-led section after the
  documents; the compact variant in subdirectories omits the tracked-size,
  contributor, and language scans and links to About for them). On-disk paths
  are not repeated here: the PathBar is the single path band.
  - Description, homepage (manifest `homepage`/`repository`), topics, license
  - Links: README, License, Activity (Insights)
  - **Remotes** (§9.4), upstream ahead/behind for HEAD's branch, last fetch
  - **HEAD**: branch name or detached sha; operation in progress
  - **Working tree**: counts (staged/modified/untracked/conflicted) → Status
  - **Size**: `.git` size (`count-objects -vH` size + size-pack), worktree size
    (tracked bytes from `ls-tree -r -l`)
  - **Flags**: shallow, partial (promisor), LFS (`.gitattributes` has
    `filter=lfs`), sparse checkout, has hooks
  - Contributors: top 12 avatars + "+N" (`shortlog -sne HEAD`, mailmap-aware),
    link to Insights
  - Languages bar + legend (§11.15)
  - Related repositories (§7.3)

### 11.3 Tree — `/<repo>/-/tree/<ref>/<path>`

- Left: collapsible **file-tree source list** (lazy, one directory per request
  via `/_/frag/tree`; navigation only, at most two levels per view): it lists
  the viewed path's parent directory, marks the viewed entry current across the
  full row, and expands one level of children when that entry is a directory
  (at the root it lists the root entries). Rows are one line each, ellipsized,
  with SVG type icons; the filter box sits at its top. Right: the collapsible
  repo inspector (§11.2) at the tree root. Source list and inspector hide/show
  independently via the ref-bar toggles (`data-pane-toggle`, state in
  localStorage); the detail column is `minmax(0,1fr)`, so long names never
  blow out the grid.
- Breadcrumbs: repo / dir / dir, each linked, with copy-path button.
- Last-commit bar for the directory (latest commit touching `<path>`).
- FileTable columns: icon · name · last commit message (link) · last commit
  date, with a visible header row and fixed column widths (icon and date fixed,
  name and last commit share the rest and ellipsize). Header row `..` when not
  root.
  - Order: directories first, then files, each alphabetical (case-insensitive,
    natural number sort).
  - Entry types: dir, file, executable (icon variant), symlink (`name → target`;
    links to target if inside repo tree), submodule (`name @ shortsha`; link to
    child repo if discovered, else the URL from `.gitmodules`), nested repo (in
    `:worktree`).
  - Disk-state badge per entry when ref is `:worktree` or equals HEAD; the
    default `clean on disk` state is not labelled.
- Directory README rendered below if present.

**Last commit per entry** (fragment `/_/frag/lastcommits?repo&ref&path`): stream
`git log -z --format=%H%x00%ct%x00%an%x00%s --name-only <ref> -- <path>/`, map
each listed path to its direct child under `<path>`, assign on first sight, stop
when all assigned or after 5 000 commits or 5 s (unassigned show "—"). Cache by
`(commitSha, path)`. The fragment returns bare rows keyed by entry name; the
client patches the matching row's last-commit and date cells in place (it must
not append a second table), then drops the placeholder container. Without
JavaScript the placeholder table remains usable and the container is a plain
link to the fragment.

### 11.4 Blob — `/<repo>/-/blob/<ref>/<path>`

- File-tree sidebar, breadcrumbs, last commit touching the file, contributor
  avatars for the file ("N contributors", `shortlog -sn <ref> -- <path>`).
- File header (one pane toolbar, grouped, one control size): Preview / Code
  segmented control (equal segments; Preview only for previewable types) ·
  RefSelector · Files pane toggle | Blame (a navigation button, not a segment) |
  Raw · Copy contents · Download · Permalink · View on remote · Soft-wrap toggle
  at the right end. A bottom bar under the code carries `N lines (M loc) · size`
  · mode if executable/symlink at the left and History at the right. Outline
  (markdown headings / code symbols not required).
- Code view: table of lines with number cells as anchors (`#L12`), selection
  (click, shift-click) updates hash `#L10-L20` and highlights; copy menu (§8.4).
  Language from extension/filename/shebang/`linguist-language` attribute, passed
  as `data-lang`; highlighting in browser (§12.3). Soft-wrap toggle.
- Preview renderers:
  | Type | Rendering |
  |---|---|
  | Markdown (`.md .markdown .mdx` as md) | GFM via `marked`; relative links → blob/tree URLs at same ref; relative images → raw URLs; heading anchors |
  | Images | `<img src=raw>` with dimensions, size, checkerboard background |
  | SVG | `<img>` (never inline) + Code view available |
  | PDF | `<iframe src=raw>` (sandboxed raw) |
  | CSV / TSV | Table (first 1 000 rows), with "showing N of M rows" |
  | JSON | Pretty-printed in Code view (preview = formatted) |
  | `.ipynb` | Markdown cells rendered, code cells as code blocks, text outputs as pre; image outputs from base64 as `data:` images; other outputs omitted |
- Binary (NUL in first 8 KiB) → "Binary file · size" + download/raw.
- Too large (> `maxBlobBytes`) → "File too large to display (size)" +
  raw/download.
- **LFS pointer** (blob starts with `version
  https://git-lfs.github.com/spec/v1`) → show pointer fields; if
  `<commonDir>/lfs/objects/<oid[0:2]>/<oid[2:4]>/<oid>` exists, render that
  content as the file (and raw serves it); else "LFS object not present
  locally".
- Encoding: decode UTF-8; on failure try UTF-16 BOM; else Latin-1 with a
  "decoded as Latin-1" note.
- PathBar shows disk path + disk-state badge + object id + location.

### 11.5 Raw — `/<repo>/-/raw/<ref>/<path>`

Bytes streamed via `cat-file` (or LFS object, or disk for `:worktree`) with
headers per §6. ETag = blob id (or size+mtime for `:worktree`). `Cache-Control:
no-cache` for branch refs, `immutable` for sha refs.

### 11.6 Blame — `/<repo>/-/blame/<ref>/<path>`

- `git blame --porcelain --incremental <commit> -- <path>`, with
  `--ignore-revs-file .git-blame-ignore-revs` if that file exists in the
  worktree and `?ignore=0` isn't set (toggle shown).
- Layout: left gutter per hunk — age heat bar (10 buckets from oldest to newest
  commit in the file), avatar, subject (link to commit), relative date, "blame
  prior" button (`/-/blame/<sha>^/<orig-path>` — uses `previous` from porcelain
  to follow renames). Right: line numbers + code (highlighted in browser).
- Hovercard on commit: full sha, author, date, message first lines.
- For `:worktree`: blame without rev (§10.2).
- Large files: blame refuses above 20 000 lines with a link to Code view.

### 11.7 Commits — `/<repo>/-/commits/<ref>/<path?>`

- Toolbar: RefSelector · author filter (dropdown of top authors + free text) ·
  date range (since/until) · message search (`--grep`, `-i`) · advanced: pickaxe
  string `-S`, regex `-G`, `--first-parent`, `--no-merges`.
- With a single-file path: `--follow`; a "renamed from" marker row where the
  path changes.
- Grouped by committer date (local timezone) into "Commits on <date>" sections,
  like GitHub.
- CommitRow: subject (link; `…` expands body), ref decorations (branches, tags,
  HEAD, remote branches) as chips, author avatar + name (and "committed by X" if
  different), relative time with absolute tooltip, signature badge (`%G?`: G
  good, B bad, U untrusted, X/Y expired, R revoked, E can't check, N none — only
  render when not N; only compute when `gpg` exists on PATH), merge badge with
  parent count, short sha + copy, `<>` browse tree at commit.
- Paging: 50 per page, "Newer / Older" using `?after=<sha>` cursor (`<sha>^@`
  excluded via `--skip` fallback). Total count shown for unfiltered views.
- **Graph toggle** (`?graph=1`, or `/-/graph/<ref>`): adds SVG lane column.
  Lanes computed on the server from `--topo-order --format=%H %P` for the page
  plus carried lane state (encoded in the cursor). Lane colours cycle a fixed
  monochrome ink-intensity scale (§13). Merge/fork edges drawn as curves. MUST handle octopus merges and
  roots.

### 11.8 Commit — `/<repo>/-/commit/<sha>`

- Header: subject, body (preformatted, URLs autolinked, `#123`-style refs left
  as text), author + date, committer + date if different, signature badge, notes
  (`log -1 --notes --format=%N`), `git describe --tags` result.
- Meta row: parents (short shas linked; "1 parent" / "2 parents"), full sha +
  copy, Browse files, **Contained in**: branches and tags (fragment:
  `for-each-ref --contains <sha> refs/heads refs/tags`, capped 50), "not on any
  branch" if none.
- Patch links: `.patch` (`format-patch -1 --stdout <sha>`; allowed only in its
  `--stdout` form, §5.1), `.diff` (`diff-tree -p`).
- Diff (§11.9) vs first parent; for merges a toggle: first parent (default) /
  each parent / combined (`--cc`). Root commits diff against the empty tree.

### 11.9 DiffView (shared by commit, compare, stash, status)

- Data from `diff-tree -r -M -C --find-copies-harder=false --raw --numstat -z`
  for the file list and `-p --no-color` per file (or full patch parsed once; cap
  per §15).
- Summary: "N files changed, +X −Y", stat bar.
- Left panel: filterable tree of changed files with status icons (A M D R C T),
  +/− counts, click to jump; "viewed" checkboxes (localStorage per sha+path)
  with progress "k / N viewed".
- Per-file header: status, old → new path (with similarity %), mode change, +/−,
  buttons: copy path, view file at new/old, view on disk path, collapse, viewed.
- Body: unified (default) or split (toggle persisted). Hunk headers with
  function context. "Expand up/down/all" between hunks fetches lines from the
  blob via `/_/frag/lines?repo&blob&from&to`.
- Whitespace toggle: `?w=1` → `-w`.
- Highlighting: client highlights old-side and new-side line sequences per file
  (§12.3).
- Special cases: binary ("Binary file not shown", sizes), images (side-by-side
  old/new `<img>` with sizes; swipe/onion not required), submodule pointer
  change (`a1b2 → c3d4`, link to child repo compare if discovered), mode-only
  change, symlink target change, empty file added/deleted, LFS pointer change
  (show pointer diff + "LFS object").
- Large: files with > 1 500 changed lines or diffs > `maxDiffBytes` are
  collapsed with "Load diff" (fragment); commits with > 300 files show first 300
  + "show all".

### 11.10 Compare — `/<repo>/-/compare/<base>...<head>` (and `..`)

- Two RefSelectors with swap button and `...`/`..` toggle.
- Merge-base shown for `...`. Summary: N commits, N files, +/−, contributors.
- Commits list (CommitRow, grouped by day), then DiffView.
- `/-/compare` without args → picker with default branch as base.
- Ahead/behind summary line ("head is N ahead, M behind base").

### 11.11 Branches — `/<repo>/-/branches`

- Tabs: Overview (default + 5 most recent + 5 yours) · Yours · Active (tip < 3
  months) · Stale (≥ 3 months) · All · Remote.
- Search box.
- Row: name (link to tree), "default" badge, checked-out marker (+ worktree path
  if checked out in a linked worktree), tip subject + author + relative date,
  **ahead/behind default branch** as a split bar with numbers, upstream name +
  ahead/behind upstream, "merged" badge (`for-each-ref --merged <default>`), ref
  storage path (§8.1), compare link, view on remote.
- Remote tab: grouped by remote; each remote-tracking ref with tip and age;
  remote HEAD marked.
- Ahead/behind computed via a single `for-each-ref
  --format=%(ahead-behind:<default>)` (git ≥ 2.41) — MUST use this, not N
  `rev-list` calls.

### 11.12 Tags — `/<repo>/-/tags` and `/<repo>/-/tags/<name>`

- List sorted by creator date (`-creatordate`), search box. Row: name,
  annotated/lightweight, tagger + date (or commit date), first line of message,
  target short sha, signature badge for annotated tags, downloads (`.tar.gz`,
  `.zip`), compare-with-previous-tag link.
- Tag detail ("release" view): name, tagger, date, full message rendered as
  markdown, target commit row, commits since previous tag (by version-aware sort
  `v:refname`), DiffView summary link, downloads.

### 11.13 Local-only tabs

- **Stashes** `/-/stashes`: `log -g --format=… refs/stash`; row: `stash@{n}`,
  message, branch, date, files count. Detail `/-/stash/<n>`: like Commit page,
  diff vs first parent; shows index changes (parent 2) and untracked (parent 3)
  as separate sections when present.
- **Worktrees** `/-/worktrees`: `worktree list --porcelain -z`; row: absolute
  path (copy), branch or detached sha, HEAD subject, locked (+reason), prunable
  (+reason), bare marker, link to its repo page if under root.
- **Nested** `/-/nested`: children by kind (nested / submodule / worktree) with
  path, status summary, remote badge, link.
- **Submodules** (section within Nested): from `.gitmodules` at HEAD + `ls-tree`
  gitlink entries: name, path, URL (redacted), recorded sha, checked-out sha
  (from child repo's HEAD if present), state (in sync / differs / not
  initialized).
- **Reflog** `/-/reflog?ref=HEAD`: `log -g --format=%H%x00%gD%x00%gs%x00%ct`,
  ref switcher (HEAD + local branches), row: selector, action text, sha link,
  date. Highlights entries whose commit is not reachable from any ref
  ("unreachable" badge) — computed for the visible page via `for-each-ref
  --contains` cap.
- **Status** `/-/status`: §10.3.
- **About/internals** `/-/about`: `count-objects -vH` table, pack files (name,
  size, `.keep`/`.promisor` markers), loose object count, `.git/config`
  (redacted, read-only, monospace), `info/exclude`, `.gitattributes` at HEAD,
  hooks present (names only, sample hooks excluded), shallow boundary commits,
  `rev-parse --is-shallow-repository`, `extensions.*` config.

### 11.14 Search

- **Repo search** `/<repo>/-/search?q=&ref=&path=&case=&regex=&word=`: `git grep
  -z -n --column -I --break --heading --max-count=50 [-i] [-F|-E] [-w] -e <q>
  <ref> -- <path>` (or `--untracked` without ref for `:worktree`). Results
  grouped by file: path (link), match count, matched lines with 1 line of
  context, match highlighted. Caps: 1 000 matches / 200 files / 5 s; show
  "results truncated".
- **File finder** (`t`): modal, fuzzy match (subsequence scoring, prefer
  basename and contiguous runs) over `/_/frag/files?repo&ref` (JSON list from
  `ls-tree -r -z --name-only <ref>` or §10.2 list for `:worktree`), cached
  client-side per tree sha. Enter opens; arrows navigate.
- **Global search** `/_/search?q=&code=1`: repos by
  name/description/topic/path/remote; if `code=1`, run repo search across repos
  (HEAD only, concurrency 4, overall caps 2 000 matches / 15 s), streamed as
  each repo completes (chunked HTML fragments).

### 11.15 Insights — `/<repo>/-/insights/...`

All computed for the selected ref (default HEAD branch), cached by commit sha.
Layout: a tabbed pane — the segmented sub-navigation (Overview · Languages ·
Contributors · Activity · Code frequency) appears on every insights page and
shows exactly one pane; Overview carries only the summary visuals (language bar,
52-week activity bars, top-5 contributors, code-frequency fragment) with links
to the detail panes, while the full language tables live on Languages, the punch
card on Activity, and the weekly chart plus author table on Contributors.

- **Languages**: `ls-tree -r -l -z <ref>` sizes; language by `linguist-language`
  attr, then filename, then extension, then shebang (first 2 lines, only for
  extensionless files ≤ 1 MiB). Exclude: `linguist-vendored`,
  `linguist-generated`, `linguist-documentation` attrs (via `check-attr
  --source=<ref> -z --stdin`); vendored heuristics (`node_modules/ vendor/
  third_party/ dist/ build/ *.min.js *.min.css *.lock package-lock.json`);
  data/prose types (JSON, YAML, Markdown, CSV, text) excluded from the bar but
  listed below it. Bar percentages are shares of bar-counted bytes and sum to
  100.0; below percentages are shares of all counted tracked bytes. Lines per
  language come from one `git grep -c -z -I -e '^' <sha> --` pass (skipped past
  20,000 counted files or when grep fails — lines are then omitted rather than
  guessed). Executable files (mode 100755) count like regular files. Output:
  percentage bar + legend (top 6, rest "Other"; hovering a segment or legend
  entry shows lines · bytes · files), tables with lines, bytes and file counts.
- **Contributors**: commits per week per author (top 20), stacked area or small
  multiples (SVG rendered server-side, no chart lib); table with commits,
  first/last commit date; mailmap-aware. Chart and table both come from one
  contributors walk (no per-author history walk).
- **Activity**: 52-week commit bars; day-of-week × hour punch card.
- **Code frequency**: weekly additions/deletions from `log --numstat
  --format=%ct --no-renames <ref>` (merges excluded). Expensive → fragment,
  computed once per HEAD sha, progress indicator.
- **Global activity** `/_/activity`: latest 200 commits across all repos (`log
  --all --since=30.days` per repo, merged by date), grouped by day, each row
  prefixed with repo name; filter "mine".

### 11.16 Jujutsu (jj) pages

For repositories discovered with jj metadata (§7.5) the chrome reflects jj;
plain git repositories are unchanged:

- **Header**: `jj` badge, plus `colocated` when the workspace also has its own
  `.git`. The PathBar adds a `JJ dir` item.
- **Tabs**: primary Code · Commits · Bookmarks · Tags · Insights; secondary
  Status · Operations · Workspaces · Nested · Search · About. No Stashes,
  Reflog or Worktrees (jj has no stash; its reflog equivalent is the operation
  log).
- **Code** defaults to the working-copy commit `@` (resolved to its commit id;
  `@`/`@-`/change-id URLs resolve through jj before git). The ref selector
  offers Working copy (@), Parent (@-), Working tree (`:worktree`), bookmarks
  and tags, labelled `@`/`@-`.
- **Commits**: rows carry the change-id pill, bookmark chips and `@`,
  conflict, empty, immutable and divergent badges. The commit page adds the
  change id, a conflict banner and an evolog section ("Versions of this
  change").
- **Bookmarks** `/-/bookmarks`: local and remote bookmarks with target
  (change id + commit id), tracking and conflict (`name??`) state.
- **Status**: the working-copy diff `@-..@` rendered with DiffView, the
  `jj status` summary, and a conflicted-commits section (instead of
  staged/unstaged/untracked).
- **Operations** `/-/operations` and `/-/operations/<opId>`: the operation
  log (id, time, user, description) with each operation's patch
  (`jj op show -p`) on the detail page.
- **Workspaces** `/-/workspaces`: jj workspaces (name, root, `@`) plus the
  workspace directories discovered as related repos.
- Tags stay the Git tags in the backing store.
- Known limits: Git-ref-driven aggregate views (`--all` walks, e.g. insights
  and global search) see the backing store's refs; in colocated repos jj keeps
  them in sync, in non-colocated repos they may lag until `jj git export`.

---

## 12. Client (`public/app.ts`)

Vanilla TypeScript, built once at startup with `Bun.build` (target browser,
minify) and served at `/_/static/app.js` with a content hash in the URL.
Responsibilities only:

1. **Copy buttons** (`[data-copy]`) with fallback and tooltip.
2. **Line selection** in code/blame views; hash sync; copy menu (§8.4); scroll
   to selection on load.
3. **Lazy fragments**: `[data-frag]` elements fetched on load (or when scrolled
   into view via `IntersectionObserver`), replaced with returned HTML; errors
   show a retry link.
4. **File finder** modal (`t`), **ref selector** filtering (enhances a
   server-rendered `<details>` list).
5. **File-tree sidebar**: expand/collapse via fragments; persisted open state.
6. **Diff controls**: unified/split, whitespace, collapse, viewed checkboxes,
   expand-context requests; preferences in `localStorage` (wrapped in
   try/catch).
7. **Keyboard shortcuts**: `t` finder, `y` permalink, `p` copy disk path,
   `Shift+P` copy repo path, `b` blame, `/` focus search, `g c` code, `g h`
   commits (history), `g b` branches, `?` shortcut help. Ignored while typing in
   inputs.
8. **Relative times**: `<time datetime>` elements refreshed every 60 s; absolute
   in `title`.
9. **Syntax highlighting** (§12.3).
10. **Streaming global search**: progressive render of chunked response.

No client-side routing, no global state store, no framework, no external
requests.

### 12.3 Browser syntax highlighting

- Vendor `highlight.js` common build from `node_modules` at startup into served
  assets (`/_/static/hljs.js` + a theme CSS we write that uses our CSS variables
  for light/dark). Never load from a CDN.
- Server renders code as a table of lines; each line's text cell has
  `data-line`. The full code text for the file is also embedded once in `<script
  type="application/json" id="code-src">` (escaped) with `data-lang`.
- Client: `hljs.highlight(text, {language, ignoreIllegals:true})` (or
  `highlightAuto` limited to 10 candidate languages when unknown), then **split
  the resulting HTML into lines**, closing open `<span>`s at each `\n` and
  reopening them on the next line, and replace each line cell's content. Blame
  view uses the same function.
- Diffs: for each file, the server embeds the old-side and new-side line
  sequences (only lines present in hunks, in order, with their line numbers);
  client highlights each sequence as one text, splits, and maps back to rows.
  Context lines take the new-side rendering.
- Skip highlighting when > 1 MiB or > 20 000 lines or language is plaintext;
  show "Highlighting disabled for large file".
- Highlighting runs in `requestIdleCallback` chunks so the page stays
  responsive; content is readable (plain) before highlighting.

---

## 13. Styling (`public/app.css`)

- One stylesheet, CSS custom properties for colors/spacing/radii/fonts; light
  and dark palettes via `prefers-color-scheme`, plus a manual toggle stored in
  localStorage (`data-theme` on `<html>`).
- Layout follows the 2009 HIG layout principles (hig-09, Layout Guidelines pp.
  347–365; Windows; Controls grouping/bottom bar), adapted to scrolling web
  pages — principles and structure only. The normative core is the
  equalities, not the example pixel values (source lists at most two levels,
  navigation only; one control size per pane; grouping by white space,
  separators or group boxes chosen by density): app frame / repo frame / pane
  bands (§11); max-width centered content (1280 px) with proportional spacing
  tokens (`--space-1..5`, `--gutter: clamp(12px, 2vw, 20px)`, `--content-w`,
  `--source-w` 300 px, `--inspector-w` 296 px, `--filter-w` 220 px) instead of
  fixed window pixels; grouping hierarchy — whitespace within a toolbar group,
  a separator between groups, separator-led sections, and a bordered Box only
  around a list/code/diff surface (source lists and the inspector are splitter-
  separated, not boxed); one toolbar flex pattern and one gap scale for every
  pane toolbar; one control size per bar (regular in pane toolbars, small only
  in bottom bars and inline row actions); segmented controls only for
  equal-width view switches within one pane; tabbed panes show one pane at a
  time; pane titles/breadcrumbs inside the detail pane, meta text and paging in
  a bottom bar; consistent collapsible source list and inspector panes
  (`data-pane-toggle`, persisted); fixed column contracts on the home repo
  table and the file table so long values ellipsize instead of crushing their
  neighbours.
- Visual design is the "Phosphor" Geist direction (`geist-design.md`),
  adapted to a browser page: content surfaces are pure black (dark) or pure
  white (light); frame bands (app frame, repo frame, table headers) use the
  frame material with faint scan lines; regions are separated by 1 px
  structure lines, not by grey fills; controls at rest are outline-only; the
  rose gradient is reserved for the current selection and the single primary
  action (Search); a selection beam marks the current nav item, and selected
  code lines are a rose tint with an inset outline. Signal colours (Running,
  Paused, Failed, Info, Debug) are used only for state. Corner radius is 0
  everywhere.
- Vendored Geist Sans (UI/prose) and Geist Mono (controls, code, numbers,
  paths, metadata), both variable fonts served as local font assets from
  `/_/static/` — no network fetch. Body text is 13 px, with type roles
  following `geist-design.md` §6.2 (20 px pane headings, 12 px section
  headings/descriptions, 12 px control labels, 13 px field/code text,
  11 px metadata) adapted to the web.
- Diff colors: added/removed line and word backgrounds for both themes,
  re-derived from the Running/Failed signal tints and still meeting
  WCAG AA contrast for text.
- Language colors from `languages.json`. Data-viz exception: linguist
  language colours, identicon avatars and syntax-highlighting hues are
  domain content and keep their colours; the contribution heatmap, commit
  graph and sparklines use a monochrome ink-intensity scale instead.
- Responsive down to 768 px: single column with the detail pane first and source
  list/inspector following (collapsible via their toggles), no mobile-specific
  work beyond that.
- No CSS framework, no inline styles in markup. Browser-managed chrome (the
  window frame, native tooltips and native checkboxes/selects) is out of
  scope and is left as the browser/OS draws it.

---

## 14. Caching

| Cache | Key | Invalidation |
|---|---|---|
| Object-derived (commit info, tree listings, blob metadata, diffs, blame, language stats, file lists, last-commit-per-entry, insights) | object/commit sha (+ params) | never (LRU eviction only) |
| Repo state (branch list, tags, ahead/behind, HEAD state, summaries, sparklines, Home activity, recent activity feed, contributors-at-HEAD) | repo id + **fingerprint** | fingerprint change |
| jj metadata (head, commit meta, bookmarks, op log, evolog, workspaces, status text) | repo id + **operation id** | operation change (operation ids are also part of the fingerprint) |
| Working tree (`status`, `:worktree` listings) | repo id | TTL 2 s |
| Discovery | — | rescan |

- **Fingerprint** = hash of (`HEAD` file contents, `for-each-ref
  --format=%(objectname)%(refname)` output, mtime of `<gitDir>/index`, mtime of
  `FETCH_HEAD`). Memoized per repo for 2 s.
- LRU size by approximate bytes (default 256 MiB).
- **Optional warm cache** (`--cache-dir`, default `~/.cache/gitshelf`,
  `--no-disk-cache` to disable): persists repo summaries and Home activity
  (`summary:` and `home:` keys in `warm.json`) as JSON on exit and
  periodically; loaded at startup, where the key embeds the repo fingerprint
  so stale entries simply miss. Object-keyed stats are **not** persisted;
  they stay in the in-memory LRU only. Never inside root.

### 14.1 `cat-file` pool

Per repo, lazily start `git cat-file --batch-command -z` (still via `exec.ts`,
still under the allowlist and env), used for `info`/`contents` of blobs, trees,
commits, tags. Idle timeout 60 s; max 32 live processes (LRU close). Crash →
restart once, then fall back to one-shot `cat-file -p`.

---

## 15. Performance budgets and limits

Status: the timing rows below are **aspirational targets** — no
automated performance tests in `bun test` enforce the millisecond
budgets. The limit rows (blob/diff sizes, file and line caps, git
timeout, concurrency) are implemented as configuration caps in code.

| Item | Budget / limit (configurable) |
|---|---|
| Startup scan of 200 repos (warm FS) | < 3 s to first served page; summaries may fill after |
| Home page (200 repos, warm cache) | < 150 ms server time |
| Repo home / tree / blob (warm) | < 100 ms server time (excluding lazy fragments) |
| Commit page with ≤ 50 files | < 300 ms |
| `maxBlobBytes` for display | 2 MiB (raw has no cap, streamed) |
| `maxDiffBytes` per file inline | 512 KiB |
| Files per diff before "show all" | 300 |
| Lines for blame | 20 000 |
| Grep caps | §11.14 |
| Git/jj call timeout | 10 s (code frequency is capped at 5 000 commits and returns partial data) |
| Global concurrency | 8 git processes (and 8 jj processes) |

MUST stay usable on a repo the size of linux.git (lazy fragments,
caps, streaming): every page renders within 2 s cold or shows a
truncated/deferred state, never hangs. (Aspirational target like the
timing rows above; not enforced by an automated perf test.)

---

## 16. Testing

- `bun test`, no other test framework.
- `test/fixtures/build.sh` creates, under `$TMPDIR/gitshelf-fixtures/root`,
  repos covering the following target cases:

  Status: most cases below are built. **Not yet built** (planned, not
  currently covered): criss-cross merges (#3), a filename containing a
  newline (#11), and 5 MiB/long-line files (#17 — `huge.txt` is
  currently 100 000 short lines, about 0.5 MB, with no long-line file).
  1. empty repo (no commits); unborn non-default branch
  2. linear history 200 commits; 10 000-commit history (generated quickly with
     `fast-import`)
  3. merges, an octopus merge, criss-cross merges (criss-cross: not yet built)
  4. renames, copies, mode change, symlink, executable, file → symlink type
     change
  5. binary file, PNG image change, SVG, PDF, CSV, JSON, `.ipynb`
  6. LFS pointer with and without local object
  7. submodule (initialized + uninitialized); linked worktree (inside root and
     outside root); bare repo
  8. nested repo inside another repo's worktree (2 levels), ignored by the
     parent
  9. shallow clone; partial clone (`--filter=blob:none` from a local file://
     source with a missing blob)
  10. detached HEAD; merge in progress (conflict); rebase in progress
  11. non-UTF-8 filename, filename with spaces/newline/`#`/`?`/`%` (newline: not
      yet built); directory named `-`
  12. branch `feature/a/b`; tag and branch both named `v1`; annotated,
      lightweight tags
  13. jj repositories (only when `jj` is installed): a colocated repo with
      bookmarks, a conflicted merge and a secondary workspace, and a
      non-colocated repo whose Git store lives outside root. jj-specific tests
      skip when `jj` is absent.
  13. remote URL containing `user:token@`; remotes for github/gitlab/custom
      host; `FETCH_HEAD` present
  14. `.git-blame-ignore-revs`; `.gitattributes` with linguist overrides;
      `.mailmap`
  15. stashes (with index and untracked parts); reflog entries pointing to
      unreachable commits
  16. working tree with staged, modified, untracked, ignored, deleted files;
      symlink escaping the worktree
  17. huge file (5 MiB text), long lines (not yet built: current
      `huge.txt` is 100 000 short lines, about 0.5 MB)
- Tests:
  - **Read-only crawl** (§5.4) — MUST.
  - Unit tests for parsers (porcelain blame, status v2, raw/numstat diff,
    for-each-ref, worktree list, log `-z` formats), ref resolution (longest
    prefix), URL routing, remote URL normalization + web mapping + redaction,
    license detection, language detection, `:worktree` containment (traversal,
    symlink escape, `.git` access → rejected), HTML escaping, markdown
    sanitizing, hljs line splitting.
  - Route smoke tests: `test/routes.test.ts` requests 13 page paths
    for each of 16 fixture repo ids, accepting 200 or 404 and checking
    for the PathBar on 200s, plus specific alpha blob/blame/raw/
    commit/compare/worktree pages asserted at 200.
  - Security tests: bad Host → 421; POST other than `/_/rescan` → 405;
    cross-site `Sec-Fetch-Site` → 403; raw `.html` served as
    `text/plain` with sandbox CSP; no credentials appear in any
    response body (scan all crawled bodies for the fixture token).
  - Partial-clone test: viewing the missing blob shows "object not available
    locally" and makes no network attempt (no new files in the fixture,
    `GIT_TRACE` shows no fetch).

---

## 17. Deliverables

1. **Source tree** as in §4, TypeScript strict, `bun run src/main.ts --root
   ~/workdir` works.
2. **`package.json`** with: `"bin": {"gitshelf": "src/main.ts"}`, scripts
   `start`, `dev` (`--watch`), `test`, `fixtures`; dependencies limited to §3.
3. **CLI** (`gitshelf --help`):
   ```text
   --root <dir>            default ~/workdir
   --port <n>              default 7777 (fails clearly if in use)
   --depth <n>             default 6
   --ignore <glob>         repeatable
   --rescan-interval <s>   default 60
   --me <email>            repeatable, extra emails for "Mine"/heatmap
   --editor-url <tmpl>     e.g. vscode://file{path}:{line}
   --host-map <host=type>  repeatable (github|gitlab|bitbucket|gitea|sourcehut|azure)
   --archived <glob>       repeatable, marks repos archived
   --cache-dir <dir> / --no-disk-cache
   --config <file>         JSON with the same keys; default ~/.config/gitshelf/config.json
   --open                  open the browser via xdg-open after start
   --help                  show this help
   ```
   No `--host`.
4. **Startup output**: version, git version, root, repos found (by kind), URL
   `http://127.0.0.1:<port>/`.
5. **README.md**: install (`bun install`), run, flags, read-only guarantees
   summary, keyboard shortcuts, limitations.
6. **Test suite** (§16) passing, including the read-only crawl.
7. **`languages.json`** and license fingerprint data checked in, with source
   attribution (linguist is MIT).
8. **No generated/compiled artifacts** committed.

### Definition of done

- All MUST items in this spec implemented.
- `bun test` green on a clean machine with git ≥ 2.44.
- Manual checklist: browse every fixture repo through every tab with JS on and
  off; dark and light themes; copy every path type; verify `:worktree` shows an
  uncommitted edit within 2 s of saving it.

---

## 18. Avoid list (explicit "do not")

**Git / filesystem**
- Do not spawn git anywhere except `git/exec.ts`. Do not use a shell (`sh -c`,
  backticks, `Bun.$`).
- Do not run `git status` without `--no-optional-locks` /
  `GIT_OPTIONAL_LOCKS=0`.
- Do not run any command that can fetch, write objects, write refs, update the
  index, or create lock files: `fetch, pull, push, gc, repack, prune, fsck
  --lost-found, update-index, checkout, switch, restore, reset, stash (except
  via log -g), notes add, tag, branch (any form), remote update, submodule
  update/sync, worktree add/prune/repair, lfs …, maintenance, commit-graph
  write, multi-pack-index write, config (set/unset)`.
- Do not run `git lfs` at all, and do not let filters run (`--no-filters`,
  `--no-textconv`).
- Do not use `git log --show-signature` in list views (spawns gpg per commit).
  `%G?` also makes git verify every commit's signature (~0.5 ms per commit), so
  use it only for single-commit detail views, never for lists.
- Do not call `rev-list` per branch for ahead/behind; use `%(ahead-behind:…)`.
- Do not walk into `.git` directories during discovery, and do not read
  `.git/index` directly.
- Do not read files outside root, outside a repo's worktree/gitdir, or through
  symlinks that escape (§10.4).
- Do not trust repo content: no `eval`, no rendering repo HTML/SVG inline, no
  executing notebooks, no following repo-provided URLs server-side.

**Network / exposure**
- Do not bind anything but `127.0.0.1`. Do not add CORS headers. Do not add a
  `--host` flag "for later".
- Do not make outbound requests from server or client (no Gravatar, CDNs,
  remote fonts, analytics, update checks). Avatars are locally generated
  identicons (deterministic SVG from email hash).
- Do not echo credentials from remote URLs or config anywhere (HTML, JSON, logs,
  error messages).

**Frontend**
- Do not add React/Vue/Svelte/htmx/Alpine/jQuery, a CSS framework, Tailwind, or
  a component library.
- Do not use inline `<script>` code or inline `style=""` (CSP forbids it).
- Do not make JS mandatory for reading content.
- Do not highlight on the server; do not ship more than the common highlight.js
  build.
- Do not use GitHub's logo, name, Primer CSS files, or screenshots/assets.

**Scope**
- Do not build issues, PRs, CI, stars, users, auth, editing, notifications,
  webhooks, or a settings UI.
- Do not add a database, ORM, queue, or worker framework.
- Do not add Windows/macOS code paths.
- Do not add dependencies beyond §3 without updating this spec.

---

## 19. Milestones

Each milestone ends with `bun test` green and the read-only crawl covering
everything built so far.

**M1 — Foundation**
`exec.ts` (allowlist/env/limits) · version check · config/CLI · security layer ·
router with `/-/` + longest-prefix ref resolution · discovery + classification +
grouping · Home (names, paths, kinds, grouping, remote badges) · Repo home ·
Tree · Blob (Code + Preview for markdown/images) · Raw · PathBar + disk-state
badges · client copy buttons + line selection + browser highlighting · fixtures
+ read-only crawl test.

**M2 — History**
RefSelector · Commits (grouping, filters, paging) · Commit page + DiffView
(unified/split, whitespace, expand context, special cases) · `.patch`/`.diff` ·
Blame · Branches (ahead/behind, upstream, merged) · Tags + tag detail ·
last-commit-per-entry fragment · file-tree sidebar.

**M3 — Local state**
`:worktree` pseudo-ref (tree, file, raw, blame, finder, containment) · Status
page · Stashes · Worktrees · Nested + Submodules · Reflog · About/internals ·
Remotes panel + web deep links + availability check · archives.

**M4 — Find**
File finder · repo search (incl. `:worktree`) · global search (streamed) ·
Compare.

**M5 — Insights & polish**
Languages (attrs + heuristics) · Home derived fields
(description/license/topics/sparklines/heatmap) · Contributors · Activity · Code
frequency · commit graph · global activity · keyboard shortcuts + help · theme
toggle · warm disk cache · performance pass against a linux.git-sized repo ·
README.

---

## 20. Open items (decide during build, record here)

- Identicon style: deterministic 5×5 grid SVG from email hash (chosen; see
  `avatar` in `src/render/components/common.ts`).
- `/_/rescan`: does **not** clear object caches (chosen; object-keyed entries
  stay valid by sha).
- `languages.json`: 162 entries including the `__filenames__` map (chosen;
  extension/filename → `{name, color}`, linguist subset, MIT).
- HIG layout pass (2026-12-10, chosen): apply the 2009 HIG layout *principles*
  (grouping hierarchy, frame/body bands, source-list + detail panes, tabbed
  panes, bottom bars, preferences-style labelled fields) with proportional
  spacing tokens; no visual restyle and no Aqua window chrome — styling stays
  as-is until a separate restyle pass. Inspector is consistent and collapsible
  on every tree page (full at root, compact in subdirectories) instead of
  root-only (§11.2–11.3, §13 amended).
- HIG layout pass, second round (2026-12-10, chosen): (1) the sidebar is a
  two-level navigation source list (viewed entry current + one expanded child
  level), not a duplicate of the detail listing; (2) the inspector is the third
  column only at the tree root and a separator-led section below the documents
  in subdirectories; (3) zero-count tab pills are omitted (tabs stay visible);
  (4) the default `clean on disk` badge is not labelled; (5) the last-commit
  fragment patches existing table cells instead of appending a second table;
  (6) PathBar is the single path band (the inspector no longer repeats
  Location) and drops the Worktree item when it duplicates the current Path.
- Performance pass (2026-12-11, chosen): Home activity is one bounded
  newest-first `git log --all` walk per repo (20 000 commits), cached by
  fingerprint + my email set and persisted in the warm cache; the heatmap and
  Mine count are lazy fragments when not yet cached. `%G?` is opt-in for
  single-commit views only. Contributors chart/table reuse the one contributors
  walk. The global activity feed's commits are cached by fingerprint. Code
  frequency is capped (5 000 commits / 10 s) and returns partial data.
- Jujutsu (jj) support (2026-12-11, chosen): hybrid - the Git object layer
  keeps browsing trees/blobs/diffs/blame, and a thin read-only jj layer adds
  the metadata Git does not have. Discovery detects `.jj` (colocated and
  non-colocated workspaces); `jj/exec.ts` always passes `--ignore-working-copy`
  and a read-only allowlist; jj metadata is cached by operation id and the
  operation ids are part of the fingerprint. jj repos get Bookmarks,
  Operations and Workspaces tabs, a working-copy Status view, change-id /
  bookmark / `@` / conflict badges, evolog, and default to the working-copy
  commit `@`. Plain Git repos are unchanged. Revset search is deferred.
  Aggregate views driven by Git `--all` refs may lag in non-colocated repos
  until `jj git export`.
- Phosphor Geist restyle (2026-12-11, chosen): adopt the Geist "Phosphor"
  direction (`geist-design.md`) adapted for the web, replacing the
  GitHub/Primer look. Decided: strict zero corner radius everywhere;
  vendored Geist Sans/Mono variable fonts served locally from `/_/static/`
  (assets, not runtime deps — the §3 table is unchanged); Search is the only
  primary action (rose gradient); monochrome ink-intensity data-viz
  (heatmap, graph, sparklines), with linguist colours, identicons and
  syntax hues kept as domain content; a selection beam marks the current nav
  item; code-line selection is a rose tint plus inset outline. Dropped from
  `geist-design.md` as inapplicable to a browser page: window chrome,
  inactive-window states and the per-window identity beam (§9 there), the
  settings-window spec (§13 there), and the GPUI components. This supersedes
  the "styling stays as-is until a separate restyle pass" note in the
  2026-12-10 HIG entry above (§13 rewritten).

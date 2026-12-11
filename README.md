# gitshelf

A local, read-only, browser-based Git repository explorer. Point it at a
directory (e.g. `~/workdir`) and browse every Git repository inside it with a
GitHub/GitLab-style layout — Code, Commits, Branches, Tags and Insights —
sourced only from local repositories on disk, with the real on-disk path of
every item always one click away.

Status: Linux only · Runtime: Bun ≥ 1.2 + git ≥ 2.44 · No network access.

## Install

```sh
bun install
```

## Run

```sh
bun run src/main.ts --root ~/workdir
# or, after linking:
gitshelf --root ~/workdir --port 7777
```

Then open <http://127.0.0.1:7777/>.

### Flags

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

There is no `--host` flag: the server binds `127.0.0.1` only, hard-coded.

## Read-only guarantees

- `src/git/exec.ts` is the only place that spawns git. It enforces a
  subcommand allowlist, `--no-optional-locks`, `GIT_NO_LAZY_FETCH=1`,
  `GIT_OPTIONAL_LOCKS=0`, `gc.auto=0`, timeouts and byte/concurrency caps.
- No writes to repositories: no fetch/pull/push/checkout/commit/config edits.
- Only `GET`/`HEAD` are served (except `POST /_/rescan`, which only
  refreshes in-memory discovery state); bad `Host` headers get `421`,
  cross-site `Sec-Fetch-Site` gets `403`.
- Credentials in remote URLs and config are redacted everywhere.
- `test/routes.test.ts` snapshots every fixture file (path, mtime, size),
  then crawls from seed URLs following same-host links to depth 2 (capped
  at 400 fetches; non-200 responses are skipped, and the crawl asserts only
  that more than 20 URLs were visited), and fails if anything on disk
  changed.

## Keyboard shortcuts

| Key | Action |
|---|---|
| `t` | File finder |
| `y` | Permalink (pin URL to current commit sha) |
| `p` | Copy absolute disk path of current item |
| `Shift+P` | Copy repository worktree path |
| `b` | Blame |
| `/` | Focus search |
| `g c` / `g h` / `g b` | Code / History / Branches |
| `?` | Shortcut help |

## The `:worktree` pseudo-ref

Append `/-/tree/%3Aworktree/` to a repo URL to browse files exactly as they
exist on disk right now — including uncommitted and untracked changes.
Paths are containment-checked; `.git` and symlinks escaping the worktree are
rejected.

## Testing

```sh
bun run fixtures   # builds fixture repos under $TMPDIR/gitshelf-fixtures
bun test
```

## Limitations

- Linux only.
- No issues/PRs/CI/stars/auth/editing — by design (§2 of SPEC.md).
- Syntax highlighting happens in the browser (vendored highlight.js common
  build, served locally); pages are fully readable without JavaScript.
- Very large repos rely on lazy fragments and caps (§15 of SPEC.md) to stay
  responsive; some views show truncated/deferred states instead of hanging.
- Language/license detection is a linguist subset (`src/render/languages.json`,
  linguist is MIT).

See `SPEC.md` for the full specification.

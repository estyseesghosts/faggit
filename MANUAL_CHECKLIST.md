# Manual checklist (Definition of Done) — recorded run

Date: 2026-12-09 · Server: `bun run src/main.ts --root /tmp/gitshelf-fixtures/root --port 17943 --cache-dir /tmp/opencode/gitshelf-warm`
Fixtures: `test/fixtures/build.sh` output (17 repos discovered). Method: HTTP-level
verification with `curl` (unavailable-GUI environment), plus static-asset and
byte-level checks of the served JS/CSS. Items that need a real browser are
marked accordingly — no screenshots were taken.

## Warm disk cache (§14)

- [x] First run: `GET /` → 200 in 0.096s (summaries computed).
- [x] `SIGTERM` → `/tmp/opencode/gitshelf-warm/warm.json` written:
  `version 1`, 17 entries under `summaries`, keys like
  `summary:alpha:883564a6` with real values (description “Alpha fixture repo”, branch counts).
- [x] Restart: startup log prints `Loaded 17 warm repo summaries from disk cache`.
- [x] Unit test: round-trip, non-summary entries excluded, malformed documents
  rejected, `../escape.json` refused (`test/unit.test.ts` warm-cache suite).

## JS disabled (pages complete without JavaScript)

Plain `curl` responses (no JS executed) verified:

- [x] Home lists all repositories with names/paths/badges.
- [x] Tree page shows the file table.
- [x] README preview is rendered server-side (“Alpha is a fixture…”).
- [x] Code view lines are plain text in the HTML with `#L1` anchors.
- [x] Commit page contains diff hunks (`difffile` blocks).
- [x] Commits list contains subjects/grouping.
- [x] Lazy fragments degrade to “Load …” links (`data-frag` placeholders).

## JS enabled (static verification; no GUI browser in this environment)

- [x] `/_/static/app.js` (11,321 B), `hljs.js` (167,932 B), `app.css`,
  `hljs.css`, `icons.svg` all served 200 with ETag/cache headers.
- [x] Served `app.js` re-parses/re-builds cleanly with `bun build`.
- [x] `app.js` contains the `[data-copy]` handler and theme persistence
  (`gitshelf-theme` localStorage key).
- [ ] Visual in-browser rendering (highlighting paint, finder modal,
  split-diff toggle) — **not** screenshot-verified; no browser available here.

## Themes (light/dark)

- [x] Light palette is the default `:root` (`--bg:#ffffff`).
- [x] Dark palette via `@media (prefers-color-scheme: dark)` (`--bg:#0d1117`)
  and via `html[data-theme="dark"]` / `[data-theme="light"]` overrides.
- [x] Theme toggle button present in the top bar; choice persisted by client JS.
- [ ] Side-by-side visual comparison — not possible without a browser here.

## Copy paths (every path type, `data-copy` targets found in served HTML)

- [x] Home: root path + every repo worktree path.
- [x] Repo tree PathBar: worktree path, git dir, clone command; latest-commit sha.
- [x] Blob PathBar: absolute file path, blob oid, object location
  (`loose: /tmp/.../alpha/.git/objects/8d/1135...`).
- [x] Commit page: `git -C /tmp/.../alpha show c7d41007...`.
- [x] Branches: ref-storage paths (loose/packed) + linked-worktree paths.
- [x] Stashes: `git -C /tmp/.../alpha stash show -p stash@{0}`.
- [x] Worktrees tab: every worktree absolute path (incl. outside-root worktree).
- [x] About: worktree and git-dir paths.
- [ ] Actual clipboard write — client JS only; `navigator.clipboard` path is
  code-reviewed and served, not click-tested without a browser.

## `:worktree` reflects edits within 2 s

- [x] Wrote `check-latency.txt` (untracked) into fixture `alpha`;
  `GET /alpha/-/blob/%3Aworktree/check-latency.txt` → 200 in **0.015s** with content.
- [x] Appended an edit; refetch → 200 in **0.015s**, edited content visible
  (total elapsed since write ≈ 0.05s, well under the 2 s bound).
- [x] File listed in `/-/tree/%3Aworktree/` while present; gone after removal.
- [x] Fixture restored (`git status` back to its original dirty-fixture state).

## Automated gates on the same tree

- [x] `bun test` — green (see test run recorded with this commit).
- [x] `bunx tsc --noEmit` — clean.
- [x] Read-only crawl — included in `bun test` (snapshot diff empty).

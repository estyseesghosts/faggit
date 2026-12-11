# Manual checklist (Definition of Done) — recorded run

Date: 2026-12-09 · Server: `bun run src/main.ts --root
/tmp/gitshelf-fixtures/root --port 17943 --cache-dir
/tmp/opencode/gitshelf-warm`
Fixtures: `test/fixtures/build.sh` output (17 repos discovered).
Method: first an HTTP-level pass with `curl`, then a real
headless-Chromium pass (Playwright, script in
`test/manual/browser-check.mjs`) with screenshots, real clicks, and
clipboard read-back.

## Warm disk cache (§14)

- [x] First run: `GET /` → 200 in 0.096s (summaries computed).
- [x] `SIGTERM` → `/tmp/opencode/gitshelf-warm/warm.json` written:
  `version 1`, 17 entries under `summaries`, keys like
  `summary:alpha:883564a6` with real values (description “Alpha
  fixture repo”, branch counts).
- [x] Restart: startup log prints `Loaded 17 warm repo summaries from
  disk cache`.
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

## JS enabled — real headless Chromium (Playwright)

Reproducible script: `test/manual/browser-check.mjs` (Playwright is a
dev-only dependency; browsers fetched with `bunx playwright install chromium`).
Run: `GS_BASE=http://127.0.0.1:17943 bun test/manual/browser-check.mjs`
against a fixture server. Final run: **39/39 PASS, 0 fail**, no page
errors.

Evidence artifacts (screenshots and `results.json`) are written
outside the repo to `GS_SHOTS` (default `/tmp/opencode/shots/`) and
are not committed, so the 39/39 result and the screenshot hashes
below record that run and cannot be verified from a fresh clone
alone. To reproduce: build the fixtures (`bun run fixtures`), start
a fixture server as in the header above, install Playwright
Chromium (`bunx playwright install chromium`), and re-run the
script with `GS_BASE` and `GS_SHOTS` set; hashes may differ with
browser or font versions.

- [x] Every alpha tab browsed in-browser (12 tabs, all HTTP 200):
  Code, Commits, Branches, Tags, Stashes, Worktrees, Nested, Insights,
  Status, Reflog, Search, About.
- [x] Lazy last-commit fragment loads (rows appear in `.fragwrap`).
- [x] Browser syntax highlighting: 5 hljs spans injected in the blob code view.
- [x] Diff highlighting: 133 spans injected on the initial commit.
- [x] Diff “viewed” checkbox persists across reload (localStorage).
- [x] File finder (`t`): modal opens, fuzzy match finds `src/core.ts`,
  Enter navigates to the blob page.
- [x] JS-disabled context in the same browser: tree content renders and
  the fragment “Load” link is present.

Screenshots (1400×900, outside the repo at `/tmp/opencode/shots/`):

| File | sha256 (first 16) |
|---|---|
| light-tree.png | 57a0b9458dc59f30 |
| light-tree-frag.png | 0d1dabc0ad789591 |
| light-blob.png | 62c14a36081b08c8 |
| finder.png | d155de7d7ea3a177 |
| dark-tree.png | 8f6dc4792d7702bc |
| dark-blob.png | bfd33feac831a062 |
| commit-diff.png | c4ff501b8b4e4d0a |
| nojs-tree.png | 5bb42a4c582e8236 |

## Themes (light/dark) — in-browser

- [x] Light is the default (`--bg:#ffffff`); dark via
  `prefers-color-scheme` and `[data-theme]` overrides (`--bg:#0d1117`).
- [x] Clicking the theme toggle sets `html[data-theme="dark"]`,
  persists in `localStorage` (`gitshelf-theme=dark`) and survives reload.
- [x] Dark screenshots taken (tree + blob; body background `rgb(13,17,23)`);
  returned to light with a second toggle click.

## Copy paths — clicked in Chromium, clipboard read back (11/11 exact)

Clipboard permissions granted to the test context; each control was really
clicked and `navigator.clipboard.readText()` compared byte-for-byte:

- [x] Home root path → `/tmp/gitshelf-fixtures/root`
- [x] Home repo worktree path → `/tmp/gitshelf-fixtures/root/alpha`
- [x] Tree PathBar worktree → `/tmp/gitshelf-fixtures/root/alpha`
- [x] Tree PathBar git dir → `/tmp/gitshelf-fixtures/root/alpha/.git`
- [x] Blob file path → `/tmp/gitshelf-fixtures/root/alpha/src/core.ts`
- [x] Blob object location →
  `loose: /tmp/gitshelf-fixtures/root/alpha/.git/objects/8d/11354e77...`
- [x] Blob “Copy contents” → `export const answer: number = 42;\n`
- [x] Commit show command →
  `git -C /tmp/gitshelf-fixtures/root/alpha show
  c7d41007ca870388b46c60d0579cc29a2ee62bdc`
- [x] Stash show command →
  `git -C /tmp/gitshelf-fixtures/root/alpha stash show -p stash@{0}`
- [x] Branch ref storage →
  `/tmp/gitshelf-fixtures/root/alpha/.git/refs/heads/main`
- [x] Worktrees tab → `/tmp/gitshelf-fixtures/root/alpha-wt`

## Bugs found by the browser run (fixed)

1. `hljs.js` was built as ESM (`export{...}`), which a classic `<script>`
   rejects (`Unexpected token 'export'`, `window.hljs` never set).
   Fixed: `hljs-entry.ts` has no exports and both client bundles are built
   with `format: 'iife'`.
2. Code/blame/diff JSON payloads were HTML-escaped inside
   `<script type="application/json">`; script data is not entity-decoded,
   so `JSON.parse` silently failed and highlighting never ran.
   Fixed: payloads are raw JSON with `<` encoded as `\u003c`.
3. Root-commit diffs rendered 0 files: `opts.parent ?? \`${sha}^\``
   turned the explicit `null` (root) sentinel back into a nonexistent rev.
   Fixed: only `undefined` defaults to the first-parent rev
   (initial commit now shows its 18 files).

## `:worktree` reflects edits within 2 s

- [x] Wrote `check-latency.txt` (untracked) into fixture `alpha`;
  `GET /alpha/-/blob/%3Aworktree/check-latency.txt` → 200 in
  **0.015s** with content.
- [x] Appended an edit; refetch → 200 in **0.015s**, edited content visible
  (total elapsed since write ≈ 0.05s, well under the 2 s bound).
- [x] File listed in `/-/tree/%3Aworktree/` while present; gone after removal.
- [x] Fixture restored (`git status` back to its original dirty-fixture state).

## Automated gates on the same tree

- [x] `bun test` — green (see test run recorded with this commit).
- [x] `bunx tsc --noEmit` — clean.
- [x] Read-only crawl in `test/routes.test.ts` — included in
  `bun test` (snapshot diff empty).

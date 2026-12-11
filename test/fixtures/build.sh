#!/usr/bin/env bash
#
# Builds the gitshelf test fixture repositories under a fixtures directory.
#
# Environment:
#   GS_FIXTURES_DIR  Fixtures directory to (re)create. Defaults to
#                    "${TMPDIR:-/tmp}/gitshelf-fixtures". Tests pass a fresh
#                    mkdtemp directory here so runs are hermetic.
#   TMPDIR           Base for the default fixtures directory.
#
# Side effects: removes and recreates GS_FIXTURES_DIR (guarded, see below)
# and writes a .build-version stamp (cksum of this script) into it so
# callers can detect stale fixtures after this script changes. Git identity
# is configured only in a gitconfig file inside the fixtures directory
# (GIT_CONFIG_GLOBAL); the developer's real global config is never touched.

set -euo pipefail

#######################################
# Print an error message to STDERR.
# Globals:
#   None
# Arguments:
#   Message words, joined with spaces.
# Outputs:
#   Writes to STDERR.
# Returns:
#   0 (printing only).
#######################################
err() {
  echo "[build-fixtures] $*" >&2
}

FIXTURES_DIR="${GS_FIXTURES_DIR:-${TMPDIR:-/tmp}/gitshelf-fixtures}"
ROOT="${FIXTURES_DIR}/root"
OUTSIDE="${FIXTURES_DIR}/outside-wt"
export GIT_CONFIG_GLOBAL="${FIXTURES_DIR}/gitconfig"

# Version stamp must be computed before any cd below (relative path).
BUILD_STAMP="$(cksum "${BASH_SOURCE[0]}")"

# Sanity guard before rm -rf: refuse anything that is not clearly a
# dedicated gitshelf fixtures directory.
if [[ -z "${FIXTURES_DIR}" || "${FIXTURES_DIR}" == "/" ]]; then
  err "Refusing to remove '${FIXTURES_DIR}'"
  exit 1
fi
if [[ -n "${HOME:-}" && "${FIXTURES_DIR}" == "${HOME}" ]]; then
  err "Refusing to remove home directory '${FIXTURES_DIR}'"
  exit 1
fi
fixtures_base="$(basename "${FIXTURES_DIR}")"
case "${fixtures_base}" in
  gitshelf-fixtures|gitshelf-fixtures-*|gitshelf-routes-*)
    ;;
  *)
    err "Refusing to remove '${FIXTURES_DIR}': unexpected directory name"
    err "Expected a gitshelf-fixtures* or gitshelf-routes-* directory."
    exit 1
    ;;
esac

rm -rf "${FIXTURES_DIR}"
mkdir -p "${ROOT}"

export GIT_AUTHOR_NAME="Ada Dev" GIT_AUTHOR_EMAIL="ada@example.com"
export GIT_COMMITTER_NAME="Ada Dev" GIT_COMMITTER_EMAIL="ada@example.com"
export GIT_CONFIG_NOSYSTEM=1

# Fixture-local global config: identity + defaults, never the real ~/.gitconfig.
git config --file "${GIT_CONFIG_GLOBAL}" user.email "ada@example.com"
git config --file "${GIT_CONFIG_GLOBAL}" user.name "Ada Dev"
git config --file "${GIT_CONFIG_GLOBAL}" init.defaultBranch main
git config --file "${GIT_CONFIG_GLOBAL}" protocol.file.allow always

# --- alpha: main feature-rich repo ---
mkdir -p "$ROOT/alpha/src" "$ROOT/alpha/-"
cd "$ROOT/alpha" && git init -q -b main
cat > README.md <<'EOF'
# Alpha

Alpha is a fixture repository for gitshelf tests with a friendly description paragraph.

## Usage

Run it.
EOF
printf 'MIT License\n\nPermission is hereby granted, free of charge, to any person obtaining a copy of this software.\n' > LICENSE
printf '{"name":"alpha","description":"Alpha fixture repo","keywords":["fixture","test"],"license":"MIT"}\n' > package.json
printf 'export const answer: number = 42;\n' > src/main.ts
printf 'print("hello")\n' > src/app.py
printf 'a,b\n1,2\n3,4\n' > data.csv
printf '{"a": 1, "b": [1,2,3]}\n' > data.json
printf '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><rect width="10" height="10" fill="red"/></svg>\n' > img.svg
printf '<!doctype html>\n<html><head><title>Fixture page</title><script>alert(1)</script></head><body><h1>Fixture HTML page</h1></body></html>\n' > page.html
printf '%%PDF-1.4\n1 0 obj<</Type/Catalog>>endobj\ntrailer<</Root 1 0 R>>\n%%%%EOF\n' > doc.pdf
python3 -c "import sys; sys.stdout.buffer.write(b'\\x89PNG\\r\\n\\x1a\\n' + b'\\x00'*32)" > img.png
printf 'version https://git-lfs.github.com/spec/v1\noid sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\nsize 1234\n' > lfsfile.bin
printf 'version https://git-lfs.github.com/spec/v1\noid sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb\nsize 5\n' > lfspresent.bin
printf '*.log\nnested-inner/\nignored.bin\n' > .gitignore
printf 'Ada Dev <ada@example.com>\n' > .mailmap
printf '# blame ignore revs\n' > .git-blame-ignore-revs
printf '*.gen linguist-generated=true\nsrc/*.dat linguist-language=Python\n' > .gitattributes
printf 'x\n' > "./-/dashfile.txt"
printf '{"cells":[{"cell_type":"markdown","source":["# Hi\\n"]},{"cell_type":"code","source":["print(1)"],"outputs":[{"text":"1\\n"}]}]}\n' > nb.ipynb
printf 'secret log\n' > app.log
printf 'SECRETTOKEN123\n' > secret-token.txt
# The token file must never be committed (redaction tests scan for it);
# keep it untracked-but-ignored so crawls would expose a leak.
printf 'secret-token.txt\n' >> .gitignore
git add -A; git commit -qm "Initial alpha commit with a long subject"
# LFS local object for lfspresent
mkdir -p .git/lfs/objects/bb/bb
printf 'hello' > .git/lfs/objects/bb/bb/bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb
# executive + symlink + rename history
printf '#!/bin/sh\necho hi\n' > run.sh && chmod +x run.sh
ln -s src/main.ts link.ts
git add -A; git commit -qm "Add executable and symlink"
git mv src/main.ts src/core.ts
git commit -qm "Rename main to core"
# file -> symlink type change
rm src/app.py && ln -s core.ts src/app.py
git add -A; git commit -qm "Change app.py to symlink"
# branches feature/a/b, merges, octopus
git checkout -qb feature/a/b
printf 'feature\n' > feature.txt; git add -A; git commit -qm "Feature work"
git checkout -q main
printf 'main2\n' > main.txt; git add -A; git commit -qm "Main work"
git merge -q --no-ff feature/a/b -m "Merge feature/a/b"
git checkout -qb octo1; printf 'o1\n' > octo1.txt; git add -A; git commit -qm "octo1"
git checkout -qb octo2 main; printf 'o2\n' > octo2.txt; git add -A; git commit -qm "octo2"
git checkout -q main
if ! git merge -q octo1 octo2 -m "Octopus merge"; then
  err "Octopus merge failed; alpha fixture is incomplete"
  exit 1
fi
# tags: branch and tag both named v1, annotated + lightweight
git branch v1
git tag v1
git tag -a v1.0 -m "Release 1.0"
git tag light
# remotes with token + custom host + FETCH_HEAD
git remote add origin https://user:SECRETTOKEN123@github.com/owner/alpha.git
git remote add corp https://git.corp.example/team/alpha.git
git remote add gl https://gitlab.com/owner/glalpha.git
HEAD_SHA=$(git rev-parse HEAD)
printf '%s\t\tbranch main of https://user:SECRETTOKEN123@github.com/owner/alpha.git\n' "$HEAD_SHA" > .git/FETCH_HEAD
# 200 commits linear on main via empty commits altering counter file
python3 - <<'PY'
import subprocess
for i in range(200):
    with open("counter.txt","a") as f: f.write(f"{i}\n")
    subprocess.run(["git","add","counter.txt"],check=True)
    subprocess.run(["git","commit","-q","-m",f"Counter {i}"],check=True, env={**__import__('os').environ})
PY
git update-ref refs/heads/v1 HEAD
# stash with index + untracked parts
printf 'staged change\n' >> src/core.ts; git add src/core.ts
printf 'unstaged change\n' >> src/core.ts
printf 'untracked stash file\n' > stash-untracked.txt
if ! git stash push -q -u -m "fixture stash"; then
  err "git stash push failed; alpha fixture is incomplete"
  exit 1
fi
# dirty working tree: staged, modified, untracked, ignored, deleted,
# escaping symlink. data.csv is removed from disk only, so status reports
# it as deleted while the index entry remains.
printf 'dirty staged\n' >> README.md; git add README.md
printf 'dirty unstaged\n' >> src/core.ts
printf 'new untracked\n' > untracked.txt
printf 'x\n' > app.log
git checkout -q HEAD -- data.csv
rm -f data.csv
# Escaping symlink target lives OUTSIDE the fixture root with distinctive
# contents, so route tests can prove the target bytes are never served.
printf 'OUTSIDE-SECRET-CONTENTS-12345\n' > "${FIXTURES_DIR}/outside-secret.txt"
ln -s "${FIXTURES_DIR}/outside-secret.txt" escape-link
ln -s src inside-link
# nested repo (ignored by parent)
mkdir -p nested-inner && cd nested-inner && git init -q -b main && printf 'inner\n' > inner.txt && git add -A && git commit -qm "Nested inner" && cd ..
mkdir -p nested-inner/deep && cd nested-inner/deep && mkdir -p inner2 && cd inner2 && git init -q -b main && printf 'deep\n' > deep.txt && git add -A && git commit -qm "Deep nested" && cd "$ROOT/alpha"
# linked worktrees inside and outside root
if ! git worktree add -q "$ROOT/alpha-wt" -b wtbranch; then
  git worktree add -q "$ROOT/alpha-wt" HEAD
fi
if [[ ! -e "$ROOT/alpha-wt/.git" ]]; then
  err "Linked worktree alpha-wt was not created"
  exit 1
fi
if ! git worktree add -q "$OUTSIDE" -b outsidewt; then
  git worktree add -q "$OUTSIDE" HEAD
fi
if [[ ! -e "$OUTSIDE/.git" ]]; then
  err "Outside worktree was not created"
  exit 1
fi

# --- empty repo ---
mkdir -p "$ROOT/empty" && cd "$ROOT/empty" && git init -q -b main

# --- bare repo (clone --bare from alpha) ---
if ! git clone -q --bare "$ROOT/alpha" "$ROOT/alpha.git"; then
  mkdir -p "$ROOT/alpha.git" && cd "$ROOT/alpha.git" && git init -q --bare
fi
if [[ ! -d "$ROOT/alpha.git/objects" ]]; then
  err "Bare alpha.git fixture was not created"
  exit 1
fi

# --- detached HEAD repo ---
mkdir -p "$ROOT/detached" && cd "$ROOT/detached" && git init -q -b main
printf 'a\n' > a.txt && git add -A && git commit -qm one
printf 'b\n' >> a.txt && git add -A && git commit -qm two
git checkout -q HEAD~1

# --- merge in progress (conflict) ---
mkdir -p "$ROOT/conflict" && cd "$ROOT/conflict" && git init -q -b main
printf 'base\n' > f.txt && git add -A && git commit -qm base
git checkout -qb other && printf 'other\n' > f.txt && git add -A && git commit -qm other
git checkout -q main && printf 'main\n' > f.txt && git add -A && git commit -qm mainc
# Intentional best-effort: this merge must conflict (exit non-zero) to
# leave the repo mid-merge; a clean merge would break the fixture.
git merge other || true

# --- rebase in progress ---
mkdir -p "$ROOT/rebasing" && cd "$ROOT/rebasing" && git init -q -b main
printf 'base\n' > f.txt && git add -A && git commit -qm base
git checkout -qb topic && printf 'topic\n' > f.txt && git add -A && git commit -qm topic
git checkout -q main && printf 'main\n' > f.txt && git add -A && git commit -qm mainc
git checkout -q topic
# Intentional best-effort: this rebase must stop on conflict (exit
# non-zero) to leave the repo mid-rebase.
git rebase main || true

# --- parent with submodules (initialized + uninitialized) ---
mkdir -p "$ROOT/subsrc" && cd "$ROOT/subsrc" && git init -q -b main && printf 'sub\n' > s.txt && git add -A && git commit -qm subcommit
mkdir -p "$ROOT/parent" && cd "$ROOT/parent" && git init -q -b main
printf 'parent\n' > p.txt && git add -A && git commit -qm parentinit
if ! git -c protocol.file.allow=always submodule add -q \
    "$ROOT/subsrc" submod; then
  err "Submodule add (submod) failed; parent fixture is incomplete"
  exit 1
fi
if ! git -c protocol.file.allow=always submodule add -q \
    "$ROOT/subsrc" submod2; then
  err "Submodule add (submod2) failed; parent fixture is incomplete"
  exit 1
fi
git commit -qam "add submodules"
git submodule deinit -q submod2

# --- shallow + partial clones ---
if ! git clone -q --depth 1 "file://$ROOT/alpha" "$ROOT/shallow"; then
  err "Shallow clone failed; shallow fixture is incomplete"
  exit 1
fi
if [[ ! -f "$ROOT/shallow/.git/shallow" ]]; then
  err "Shallow clone has no .git/shallow file"
  exit 1
fi
git -C "$ROOT/alpha" config uploadpack.allowFilter true
if ! git -c uploadpack.allowFilter=true clone -q --filter=blob:none \
    --no-checkout "file://$ROOT/alpha" "$ROOT/partial"; then
  err "Partial clone failed; partial fixture is incomplete"
  exit 1
fi
if [[ ! -e "$ROOT/partial/.git" ]]; then
  err "Partial clone was not created"
  exit 1
fi

# --- weird names repo ---
mkdir -p "$ROOT/weird" && cd "$ROOT/weird" && git init -q -b main
printf 'spaces\n' > "file with spaces.txt"
printf 'hash\n' > 'file#hash.txt'
printf 'q\n' > 'file?question.txt'
printf 'pct\n' > 'file%percent.txt'
python3 -c "open(b'bad\\xffname.txt','wb').write(b'nonutf8\\n')"
mkdir -p "./-"
printf 'dashdir\n' > "./-/inside.txt"
printf 'x\n' > big.txt
python3 -c "open('huge.txt','w').write('line\\n'*100000)"
git add -A && git commit -qm "weird names"

# --- dash segment repo: root/-/dashrepo ---
mkdir -p "$ROOT/-/dashrepo" && cd "$ROOT/-/dashrepo" && git init -q -b main && printf 'dashrepo\n' > d.txt && git add -A && git commit -qm dashrepo

# --- 10000-commit history via fast-import ---
mkdir -p "$ROOT/hist10k" && cd "$ROOT/hist10k" && git init -q -b main
python3 - <<'PY'
import subprocess, os
proc = subprocess.Popen(["git","fast-import","--quiet"], stdin=subprocess.PIPE, env=os.environ)
out = proc.stdin
def w(s): out.write(s.encode())
mark=1
for i in range(10000):
    w(f"commit refs/heads/main\nmark :{mark}\ncommitter Ada Dev <ada@example.com> {1700000000+i*10} +0000\n")
    w(f"data {len(f'commit {i}')}\ncommit {i}\n")
    if i>0: w(f"from :{mark-1}\n")
    w(f"M 100644 inline f.txt\ndata {len(f'line {i}')}\nline {i}\n\n")
    mark+=1
out.close(); proc.wait()
PY

# --- jj (Jujutsu) repos: colocated, merge conflict, workspace, non-colocated ---
# jj is optional: without it these directories stay plain (nonexistent)
# fixtures and jj-specific tests skip.
if command -v jj >/dev/null 2>&1; then
  # Isolate jj from the developer's own config and give it a fixture identity.
  mkdir -p "${FIXTURES_DIR}/home" "${FIXTURES_DIR}/xdg"
  jjenv=(env HOME="${FIXTURES_DIR}/home" XDG_CONFIG_HOME="${FIXTURES_DIR}/xdg"
    JJ_USER="Ada Dev" JJ_EMAIL="ada@example.com" JJ_EDITOR=true)
  jjq=(--no-pager --color=never)

  # Colocated repo (`.jj` next to `.git`) with a bookmark, a merge conflict,
  # and a secondary workspace discovered under the same root.
  mkdir -p "$ROOT/jjrepo" && cd "$ROOT/jjrepo"
  "${jjenv[@]}" jj git init "${jjq[@]}"
  printf 'base\n' > base.txt
  "${jjenv[@]}" jj describe -m "base change" "${jjq[@]}"
  "${jjenv[@]}" jj bookmark create main -r @ "${jjq[@]}"
  "${jjenv[@]}" jj new 'main' -m "left side" "${jjq[@]}"
  printf 'left\n' > f.txt
  "${jjenv[@]}" jj bookmark create left -r @ "${jjq[@]}"
  "${jjenv[@]}" jj new 'main' -m "right side" "${jjq[@]}"
  printf 'right\n' > f.txt
  "${jjenv[@]}" jj bookmark create right -r @ "${jjq[@]}"
  "${jjenv[@]}" jj new 'left' 'right' -m "merge with conflict" "${jjq[@]}"
  "${jjenv[@]}" jj workspace add "$ROOT/jjws" --name ws2 -r 'main' "${jjq[@]}"

  # Non-colocated repo: no `.git` in the workspace; the Git store lives
  # outside the browser root.
  git init -q --bare "${FIXTURES_DIR}/jj-store.git"
  mkdir -p "$ROOT/jjnonco" && cd "$ROOT/jjnonco"
  "${jjenv[@]}" jj git init --git-repo="${FIXTURES_DIR}/jj-store.git" "${jjq[@]}"
  printf 'nonco\n' > n.txt
  "${jjenv[@]}" jj describe -m "non-colocated change" "${jjq[@]}"
  cd "$ROOT"
fi

# Version stamp: "<cksum crc> <cksum bytes>" of this script.
read -r stamp_crc stamp_bytes _ <<<"${BUILD_STAMP}"
printf '%s %s\n' "${stamp_crc}" "${stamp_bytes}" \
  > "${FIXTURES_DIR}/.build-version"

echo "Fixtures built at $ROOT"

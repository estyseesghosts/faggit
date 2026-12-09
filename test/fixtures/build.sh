#!/usr/bin/env bash
set -euo pipefail
ROOT="${TMPDIR:-/tmp}/gitshelf-fixtures/root"
OUTSIDE="${TMPDIR:-/tmp}/gitshelf-fixtures/outside-wt"
rm -rf "${TMPDIR:-/tmp}/gitshelf-fixtures"
mkdir -p "$ROOT"
export GIT_AUTHOR_NAME="Ada Dev" GIT_AUTHOR_EMAIL="ada@example.com"
export GIT_COMMITTER_NAME="Ada Dev" GIT_COMMITTER_EMAIL="ada@example.com"
export GIT_CONFIG_NOSYSTEM=1 HOME="${HOME:-/root}"
git config --global user.email "ada@example.com" 2>/dev/null || true
git config --global user.name "Ada Dev" 2>/dev/null || true
git config --global init.defaultBranch main 2>/dev/null || true
git config --global protocol.file.allow always 2>/dev/null || true

commit_all() { git add -A && git commit -q -m "${1:-commit}" || true; }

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
git merge -q octo1 octo2 -m "Octopus merge" || true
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
# 200 commits linear on a side branch then merge? Keep on main via empty commits altering counter file
python3 - <<'PY'
import subprocess
for i in range(200):
    with open("counter.txt","a") as f: f.write(f"{i}\n")
    subprocess.run(["git","add","counter.txt"],check=True)
    subprocess.run(["git","commit","-q","-m",f"Counter {i}"],check=True, env={**__import__('os').environ})
PY
git update-ref refs/heads/v1 HEAD 2>/dev/null || true
# stash with index + untracked parts
printf 'staged change\n' >> src/core.ts; git add src/core.ts
printf 'unstaged change\n' >> src/core.ts
printf 'untracked stash file\n' > stash-untracked.txt
git stash push -q -u -m "fixture stash" || true
# dirty working tree: staged, modified, untracked, ignored, deleted, escaping symlink
printf 'dirty staged\n' >> README.md; git add README.md
printf 'dirty unstaged\n' >> src/core.ts
printf 'new untracked\n' > untracked.txt
printf 'x\n' > app.log
git rm -q --cached data.csv 2>/dev/null || true
# restore data.csv as deleted-on-disk tracked: remove file but keep index entry
git checkout -q HEAD -- data.csv 2>/dev/null || true
rm -f data.csv
ln -s /etc/hostname escape-link 2>/dev/null || true
ln -s src inside-link 2>/dev/null || true
# nested repo (ignored by parent)
mkdir -p nested-inner && cd nested-inner && git init -q -b main && printf 'inner\n' > inner.txt && git add -A && git commit -qm "Nested inner" && cd ..
mkdir -p nested-inner/deep && cd nested-inner/deep && mkdir -p inner2 && cd inner2 && git init -q -b main && printf 'deep\n' > deep.txt && git add -A && git commit -qm "Deep nested" && cd "$ROOT/alpha"
# linked worktrees inside and outside root
git worktree add -q "$ROOT/alpha-wt" -b wtbranch 2>/dev/null || git worktree add -q "$ROOT/alpha-wt" HEAD
git worktree add -q "$OUTSIDE" -b outsidewt 2>/dev/null || true

# --- empty repo ---
mkdir -p "$ROOT/empty" && cd "$ROOT/empty" && git init -q -b main

# --- bare repo (clone --bare from alpha) ---
git clone -q --bare "$ROOT/alpha" "$ROOT/alpha.git" 2>/dev/null || (mkdir -p "$ROOT/alpha.git" && cd "$ROOT/alpha.git" && git init -q --bare)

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
git merge other || true

# --- rebase in progress ---
mkdir -p "$ROOT/rebasing" && cd "$ROOT/rebasing" && git init -q -b main
printf 'base\n' > f.txt && git add -A && git commit -qm base
git checkout -qb topic && printf 'topic\n' > f.txt && git add -A && git commit -qm topic
git checkout -q main && printf 'main\n' > f.txt && git add -A && git commit -qm mainc
git checkout -q topic && (git rebase main || true)

# --- parent with submodules (initialized + uninitialized) ---
mkdir -p "$ROOT/subsrc" && cd "$ROOT/subsrc" && git init -q -b main && printf 'sub\n' > s.txt && git add -A && git commit -qm subcommit
mkdir -p "$ROOT/parent" && cd "$ROOT/parent" && git init -q -b main
printf 'parent\n' > p.txt && git add -A && git commit -qm parentinit
git -c protocol.file.allow=always submodule add -q "$ROOT/subsrc" submod 2>/dev/null || true
git -c protocol.file.allow=always submodule add -q "$ROOT/subsrc" submod2 2>/dev/null || true
git commit -qam "add submodules" || true
git submodule deinit -q submod2 2>/dev/null || true

# --- shallow + partial clones ---
git clone -q --depth 1 "file://$ROOT/alpha" "$ROOT/shallow" 2>/dev/null || true
git -C "$ROOT/alpha" config uploadpack.allowFilter true
git -c uploadpack.allowFilter=true clone -q --filter=blob:none --no-checkout "file://$ROOT/alpha" "$ROOT/partial" 2>/dev/null || true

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
git add -A && git commit -qm "weird names" || true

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

# --- repo with custom-host remote already in alpha; ensure file:// remote on shallow doesn't break ---
echo "Fixtures built at $ROOT"

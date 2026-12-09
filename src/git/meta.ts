/** Description/topics/license/flags/head-state metadata. */
import { readdir, readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import type { Repo } from '../context';
import { runGit } from './exec';
import { targetOf, pathExists } from './repo';
import { readBlobAt, decodeText } from './blob';
import { configGet } from './remotes';

async function readHeadText(repo: Repo, ref: string, path: string): Promise<string | null> {
  const bytes = await readBlobAt(repo, ref, path);
  if (!bytes) return null;
  return decodeText(bytes).text;
}

/** License fingerprint phrases -> SPDX id. */
export const LICENSE_FINGERPRINTS: Array<{ id: string; phrases: string[] }> = [
  { id: 'MIT', phrases: ['MIT License', 'Permission is hereby granted, free of charge'] },
  { id: 'Apache-2.0', phrases: ['Apache License', 'Version 2.0, January 2004'] },
  { id: 'GPL-3.0', phrases: ['GNU GENERAL PUBLIC LICENSE', 'Version 3, 29 June 2007'] },
  { id: 'GPL-2.0', phrases: ['GNU GENERAL PUBLIC LICENSE', 'Version 2, June 1991'] },
  { id: 'LGPL-3.0', phrases: ['GNU LESSER GENERAL PUBLIC LICENSE', 'Version 3, 29 June 2007'] },
  { id: 'LGPL-2.1', phrases: ['GNU LESSER GENERAL PUBLIC LICENSE', 'Version 2.1, February 1999'] },
  { id: 'AGPL-3.0', phrases: ['GNU AFFERO GENERAL PUBLIC LICENSE', 'Version 3, 19 November 2007'] },
  { id: 'BSD-3-Clause', phrases: ['Redistribution and use in source and binary forms', 'Neither the name'] },
  { id: 'BSD-2-Clause', phrases: ['Redistribution and use in source and binary forms'] },
  { id: 'MPL-2.0', phrases: ['Mozilla Public License', 'Version 2.0'] },
  { id: 'ISC', phrases: ['ISC License', 'Permission to use, copy, modify, and/or distribute this software'] },
  { id: 'Unlicense', phrases: ['free and unencumbered software released into the public domain'] },
  { id: 'CC0-1.0', phrases: ['CC0 1.0 Universal', 'Creative Commons Legal Code'] },
];

/** Detects license SPDX from license text. */
export function detectLicenseText(text: string): string | null {
  for (const fp of LICENSE_FINGERPRINTS) {
    if (fp.phrases.every((p) => text.includes(p))) return fp.id;
  }
  // SPDX expression in manifest handled by caller; single-word licenses.
  const t = text.slice(0, 2000).toLowerCase();
  if (/\bmit\b/.test(t) && t.includes('permission is hereby granted')) return 'MIT';
  return null;
}

/** Normalizes a manifest license field to SPDX-ish string. */
export function normalizeLicenseField(raw: string): string {
  const v = raw.trim();
  if (/^MIT$/i.test(v)) return 'MIT';
  if (/apache.*2/i.test(v)) return 'Apache-2.0';
  if (/^GPL-3/i.test(v)) return 'GPL-3.0';
  if (/^GPL-2/i.test(v)) return 'GPL-2.0';
  if (/^LGPL-3/i.test(v)) return 'LGPL-3.0';
  if (/^LGPL-2\.1/i.test(v)) return 'LGPL-2.1';
  if (/^AGPL-3/i.test(v)) return 'AGPL-3.0';
  if (/^BSD-3/i.test(v)) return 'BSD-3-Clause';
  if (/^BSD-2/i.test(v)) return 'BSD-2-Clause';
  if (/MPL-2/i.test(v)) return 'MPL-2.0';
  if (/^ISC$/i.test(v)) return 'ISC';
  if (/unlicense/i.test(v)) return 'Unlicense';
  if (/CC0/i.test(v)) return 'CC0-1.0';
  return v.split(/\s+/).slice(0, 3).join(' ') || 'Other';
}

interface ManifestInfo { description: string; topics: string[]; license: string | null; homepage: string; }

async function manifestInfo(repo: Repo, ref: string): Promise<ManifestInfo> {
  const info: ManifestInfo = { description: '', topics: [], license: null, homepage: '' };
  // package.json
  const pkg = await readHeadText(repo, ref, 'package.json');
  if (pkg) {
    try {
      const j: unknown = JSON.parse(pkg);
      if (j && typeof j === 'object') {
        const o = j as Record<string, unknown>;
        if (typeof o['description'] === 'string') info.description = o['description'] as string;
        if (Array.isArray(o['keywords'])) info.topics = (o['keywords'] as unknown[]).filter((x): x is string => typeof x === 'string');
        if (typeof o['license'] === 'string') info.license = normalizeLicenseField(o['license'] as string);
        if (typeof o['homepage'] === 'string') info.homepage = o['homepage'] as string;
        else if (o['repository'] && typeof o['repository'] === 'object') {
          const rep = o['repository'] as Record<string, unknown>;
          if (typeof rep['url'] === 'string') info.homepage = rep['url'] as string;
        }
      }
    } catch { /* ignore */ }
    if (info.description || info.license) return info;
  }
  const cargo = await readHeadText(repo, ref, 'Cargo.toml');
  if (cargo) {
    const d = /^description\s*=\s*"([^"]*)"/m.exec(cargo);
    if (d) info.description = d[1];
    const kw = /^keywords\s*=\s*\[([^\]]*)\]/ms.exec(cargo);
    if (kw) info.topics = [...kw[1].matchAll(/"([^"]+)"/g)].map((m) => m[1]);
    const lic = /^\s*license\s*=\s*"([^"]+)"/m.exec(cargo);
    if (lic) info.license = normalizeLicenseField(lic[1]);
    const hp = /^homepage\s*=\s*"([^"]+)"/m.exec(cargo);
    if (hp) info.homepage = hp[1];
    if (info.description || info.license) return info;
  }
  const py = await readHeadText(repo, ref, 'pyproject.toml');
  if (py) {
    const d = /^\s*description\s*=\s*"([^"]*)"/m.exec(py);
    if (d) info.description = d[1];
    const lic = /^\s*license\s*=\s*\{[^}]*text\s*=\s*"([^"]+)"/m.exec(py) ?? /^\s*license\s*=\s*"([^"]+)"/m.exec(py);
    if (lic) info.license = normalizeLicenseField(lic[1]);
    if (info.description) return info;
  }
  const composer = await readHeadText(repo, ref, 'composer.json');
  if (composer) {
    try {
      const j = JSON.parse(composer) as Record<string, unknown>;
      if (typeof j['description'] === 'string') info.description = j['description'] as string;
      if (Array.isArray(j['keywords'])) info.topics = (j['keywords'] as unknown[]).filter((x): x is string => typeof x === 'string');
      if (typeof j['license'] === 'string') info.license = normalizeLicenseField(j['license'] as string);
    } catch { /* ignore */ }
  }
  return info;
}

/** Top-level README-ish file names. */
export const README_NAMES = ['README.md', 'README.markdown', 'README.rst', 'README.txt', 'README', 'readme.md', 'Readme.md'];

/** Finds a README at ref root (case-insensitive). */
export async function findReadme(repo: Repo, ref: string, dirPath = ''): Promise<string | null> {
  const { listTree } = await import('./tree');
  const entries = await listTree(repo, ref, dirPath);
  for (const e of entries) {
    if (e.type !== 'file') continue;
    const lower = e.name.toLowerCase();
    if (lower === 'readme' || lower.startsWith('readme.')) return e.path;
  }
  return null;
}

/** First non-heading paragraph of README (<=200 chars). */
export function readmeBlurb(md: string): string {
  for (const rawLine of md.split('\n')) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#') || line.startsWith('![') || line.startsWith('[![') || line.startsWith('<') || line.startsWith('|')) continue;
    return line.length > 200 ? `${line.slice(0, 197)}…` : line;
  }
  return '';
}

/** Repo description for a ref. */
export async function repoDescription(repo: Repo, ref: string | null): Promise<string> {
  let desc = '';
  try {
    const p = join(repo.commonDir, 'description');
    desc = (await readFile(p, 'utf8')).trim();
  } catch { desc = ''; }
  if (desc && !desc.startsWith('Unnamed repository')) return desc;
  if (ref) {
    const man = await manifestInfo(repo, ref);
    if (man.description) return man.description;
    const readme = await findReadme(repo, ref);
    if (readme) {
      const text = await readHeadText(repo, ref, readme);
      if (text) return readmeBlurb(text);
    }
  }
  return '';
}

/** Topics + license + homepage for a repo at ref. */
export async function repoTopicsLicense(repo: Repo, ref: string | null): Promise<{ topics: string[]; license: string | null; homepage: string }> {
  if (!ref) return { topics: [], license: null, homepage: '' };
  const man = await manifestInfo(repo, ref);
  let license = man.license;
  if (!license) {
    const { listTree } = await import('./tree');
    const entries = await listTree(repo, ref, '');
    for (const e of entries) {
      const u = e.name.toUpperCase();
      if (/^(LICENSE|LICENCE|COPYING)(\.|$)/.test(u)) {
        const text = await readHeadText(repo, ref, e.path);
        if (text) license = detectLicenseText(text) ?? 'Other';
        break;
      }
    }
  }
  return { topics: man.topics, license, homepage: man.homepage };
}

/** Flags about repo state. */
export interface RepoFlags {
  shallow: boolean;
  partial: boolean;
  lfs: boolean;
  sparse: boolean;
  hasHooks: boolean;
  operation: string | null;
}

/** Gathers repo flags. */
export async function repoFlags(repo: Repo, ref: string | null): Promise<RepoFlags> {
  const shallow = await pathExists(join(repo.commonDir, 'shallow'));
  const promisor = await configGet(repo, 'extensions.partialclone');
  let lfs = false;
  if (ref) {
    const attrs = await readHeadText(repo, ref, '.gitattributes');
    if (attrs && attrs.includes('filter=lfs')) lfs = true;
  }
  const sparse = await pathExists(join(repo.commonDir, 'info', 'sparse-checkout'));
  let hasHooks = false;
  try {
    const hooks = await readdir(join(repo.commonDir, 'hooks'));
    hasHooks = hooks.some((h) => !h.endsWith('.sample'));
  } catch { hasHooks = false; }
  let operation: string | null = null;
  const ops: Array<[string, string]> = [
    ['MERGE_HEAD', 'Merge in progress'],
    ['raw rebase marker', ''],
  ];
  void ops;
  if (await pathExists(join(repo.gitDir, 'MERGE_HEAD'))) operation = 'Merge in progress';
  else if (await pathExists(join(repo.gitDir, 'rebase-merge')) || await pathExists(join(repo.gitDir, 'rebase-apply'))) operation = 'Rebase in progress';
  else if (await pathExists(join(repo.gitDir, 'CHERRY_PICK_HEAD'))) operation = 'Cherry-pick in progress';
  else if (await pathExists(join(repo.gitDir, 'REVERT_HEAD'))) operation = 'Revert in progress';
  else if (await pathExists(join(repo.gitDir, 'BISECT_LOG'))) operation = 'Bisect in progress';
  return { shallow, partial: promisor !== undefined, lfs, sparse, hasHooks, operation };
}

/** count-objects -vH parsed. */
export async function countObjects(repo: Repo): Promise<Record<string, string>> {
  const r = await runGit(targetOf(repo), ['count-objects', '-vH']);
  const out: Record<string, string> = {};
  if (r.ok) for (const line of r.text.split('\n')) {
    const i = line.indexOf(':');
    if (i > 0) out[line.slice(0, i).trim()] = line.slice(i + 1).trim();
  }
  return out;
}

/** Hooks present (names only, samples excluded). */
export async function listHooks(repo: Repo): Promise<string[]> {
  try {
    const names = await readdir(join(repo.commonDir, 'hooks'));
    return names.filter((n) => !n.endsWith('.sample')).sort();
  } catch { return []; }
}

/** Pack files listing. */
export async function listPacks(repo: Repo): Promise<Array<{ name: string; size: number; keep: boolean; promisor: boolean }>> {
  const dir = join(repo.commonDir, 'objects', 'pack');
  const out: Array<{ name: string; size: number; keep: boolean; promisor: boolean }> = [];
  try {
    const names = await readdir(dir);
    for (const n of names) {
      if (!n.endsWith('.pack')) continue;
      const base = n.slice(0, -'.pack'.length);
      let size = 0;
      try { size = (await stat(join(dir, n))).size; } catch { size = 0; }
      out.push({ name: n, size, keep: names.includes(`${base}.keep`), promisor: names.includes(`${base}.promisor`) });
    }
  } catch { /* none */ }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

/** Shallow boundary shas. */
export async function shallowCommits(repo: Repo): Promise<string[]> {
  try {
    const t = await readFile(join(repo.commonDir, 'shallow'), 'utf8');
    return t.split('\n').map((s) => s.trim()).filter(Boolean);
  } catch { return []; }
}

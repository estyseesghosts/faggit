/** Description/topics/license/flags/head-state metadata. */
import { readdir, readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import type { Repo } from '../context';
import { runGit } from './exec';
import { targetOf, pathExists } from './repo';
import { readBlobAt, decodeText } from './blob';
import { configGet } from './remotes';
import { listTree } from './tree';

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

/** Parses JSON text into a plain object, or null when it is not an object. */
function parseJsonObject(text: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(text);
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
    return value as Record<string, unknown>;
  } catch {
    return null;
  }
}

function stringField(obj: Record<string, unknown>, key: string): string {
  const v = obj[key];
  return typeof v === 'string' ? v : '';
}

function stringArrayField(obj: Record<string, unknown>, key: string): string[] {
  const v = obj[key];
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
}

/** License field as string or (composer-style) array of strings, normalized. */
function licenseField(obj: Record<string, unknown>, key: string): string | null {
  const v = obj[key];
  if (typeof v === 'string' && v.trim()) return normalizeLicenseField(v);
  if (Array.isArray(v)) {
    const first = v.find((x): x is string => typeof x === 'string' && x.trim().length > 0);
    if (first) return normalizeLicenseField(first);
  }
  return null;
}

/** Applies a package.json/composer.json-shaped object to manifest info. */
function applyJsonManifest(info: ManifestInfo, obj: Record<string, unknown>, includeHomepage: boolean): void {
  const description = stringField(obj, 'description');
  if (description) info.description = description;
  const keywords = stringArrayField(obj, 'keywords');
  if (keywords.length > 0) info.topics = keywords;
  const license = licenseField(obj, 'license');
  if (license) info.license = license;
  if (includeHomepage) {
    const homepage = stringField(obj, 'homepage');
    if (homepage) {
      info.homepage = homepage;
    } else {
      const repo = obj['repository'];
      if (repo && typeof repo === 'object' && !Array.isArray(repo)) {
        info.homepage = stringField(repo as Record<string, unknown>, 'url');
      }
    }
  }
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Text of a TOML section (up to the next section header). Section '' means
 * the preamble before the first header. Section-aware extraction prevents
 * e.g. a `description=` under [dependencies] from posing as the package
 * description when the [package] section is parsed.
 */
function tomlSection(text: string, section: string): string {
  if (!section) {
    const idx = text.search(/^\s*\[/m);
    return idx >= 0 ? text.slice(0, idx) : text;
  }
  const header = new RegExp(`^\\s*\\[${escapeRegExp(section)}\\]\\s*(#.*)?$`, 'm');
  const m = header.exec(text);
  if (!m) return '';
  const rest = text.slice(m.index + m[0].length);
  const next = rest.search(/^\s*\[/m);
  return next >= 0 ? rest.slice(0, next) : rest;
}

function tomlStringField(sectionText: string, key: string): string {
  const re = new RegExp(`^\\s*${escapeRegExp(key)}\\s*=\\s*"([^"]*)"`, 'm');
  const m = re.exec(sectionText);
  return m ? (m[1] ?? '') : '';
}

function firstTomlStringField(sectionTexts: string[], key: string): string {
  for (const sectionText of sectionTexts) {
    const v = tomlStringField(sectionText, key);
    if (v) return v;
  }
  return '';
}

function tomlStringArrayField(sectionText: string, key: string): string[] {
  const re = new RegExp(`^\\s*${escapeRegExp(key)}\\s*=\\s*\\[([\\s\\S]*?)\\]`, 'm');
  const m = re.exec(sectionText);
  if (!m) return [];
  return [...(m[1] ?? '').matchAll(/"([^"]+)"/g)].map((x) => x[1] ?? '').filter(Boolean);
}

async function manifestInfo(repo: Repo, ref: string): Promise<ManifestInfo> {
  const info: ManifestInfo = { description: '', topics: [], license: null, homepage: '' };
  // package.json
  const pkg = await readHeadText(repo, ref, 'package.json');
  if (pkg) {
    const obj = parseJsonObject(pkg);
    if (obj) applyJsonManifest(info, obj, true);
    if (info.description || info.license) return info;
  }
  // Cargo.toml: package metadata lives in [package] (or [workspace.package]).
  const cargo = await readHeadText(repo, ref, 'Cargo.toml');
  if (cargo) {
    const scopes = [tomlSection(cargo, 'package'), tomlSection(cargo, 'workspace.package')];
    if (!scopes[0]) scopes.push(tomlSection(cargo, ''));
    info.description = firstTomlStringField(scopes, 'description');
    for (const scope of scopes) {
      const kw = tomlStringArrayField(scope, 'keywords');
      if (kw.length > 0) { info.topics = kw; break; }
    }
    const lic = firstTomlStringField(scopes, 'license');
    if (lic) info.license = normalizeLicenseField(lic);
    info.homepage = firstTomlStringField(scopes, 'homepage');
    if (info.description || info.license) return info;
  }
  // pyproject.toml: PEP 621 [project], falling back to Poetry's [tool.poetry].
  const py = await readHeadText(repo, ref, 'pyproject.toml');
  if (py) {
    const scopes = [tomlSection(py, 'project'), tomlSection(py, 'tool.poetry')];
    info.description = firstTomlStringField(scopes, 'description');
    for (const scope of scopes) {
      const kw = tomlStringArrayField(scope, 'keywords');
      if (kw.length > 0) { info.topics = kw; break; }
    }
    for (const scope of scopes) {
      const tableLic = /^\s*license\s*=\s*\{[^}]*text\s*=\s*"([^"]+)"/m.exec(scope);
      const plainLic = tableLic ? null : /^\s*license\s*=\s*"([^"]+)"/m.exec(scope);
      const lic = (tableLic ?? plainLic)?.[1] ?? '';
      if (lic) { info.license = normalizeLicenseField(lic); break; }
    }
    if (info.description || info.license) return info;
  }
  // composer.json
  const composer = await readHeadText(repo, ref, 'composer.json');
  if (composer) {
    const obj = parseJsonObject(composer);
    if (obj) applyJsonManifest(info, obj, false);
  }
  return info;
}

/** Finds a README at ref root (case-insensitive). */
export async function findReadme(repo: Repo, ref: string, dirPath = ''): Promise<string | null> {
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

/** Description from the repo's `description` file ('' when unset/default). */
async function repoDescriptionFile(repo: Repo): Promise<string> {
  try {
    const desc = (await readFile(join(repo.commonDir, 'description'), 'utf8')).trim();
    return desc && !desc.startsWith('Unnamed repository') ? desc : '';
  } catch { return ''; }
}

/** License SPDX detected from a root license file at ref, or null. */
async function licenseFromRootFiles(repo: Repo, ref: string): Promise<string | null> {
  const entries = await listTree(repo, ref, '');
  for (const e of entries) {
    const u = e.name.toUpperCase();
    if (/^(LICENSE|LICENCE|COPYING)(\.|$)/.test(u)) {
      const text = await readHeadText(repo, ref, e.path);
      return text ? (detectLicenseText(text) ?? 'Other') : null;
    }
  }
  return null;
}

/** Description/topics/license/homepage for a repo at ref, sharing one manifest read. */
export interface RepoMetadata {
  description: string;
  topics: string[];
  license: string | null;
  homepage: string;
}

/**
 * All About-section metadata for a repo at ref in a single pass: the manifest
 * files are read once instead of once per field (repoDescription and
 * repoTopicsLicense each read them independently).
 */
export async function repoMetadata(repo: Repo, ref: string | null): Promise<RepoMetadata> {
  const fileDesc = await repoDescriptionFile(repo);
  if (!ref) return { description: fileDesc, topics: [], license: null, homepage: '' };
  const man = await manifestInfo(repo, ref);
  let description = fileDesc || man.description;
  if (!description) {
    const readme = await findReadme(repo, ref);
    if (readme) {
      const text = await readHeadText(repo, ref, readme);
      if (text) description = readmeBlurb(text);
    }
  }
  const license = man.license ?? (await licenseFromRootFiles(repo, ref));
  return { description, topics: man.topics, license, homepage: man.homepage };
}

/** Repo description for a ref. */
export async function repoDescription(repo: Repo, ref: string | null): Promise<string> {
  const fileDesc = await repoDescriptionFile(repo);
  if (fileDesc || !ref) return fileDesc;
  const man = await manifestInfo(repo, ref);
  if (man.description) return man.description;
  const readme = await findReadme(repo, ref);
  if (readme) {
    const text = await readHeadText(repo, ref, readme);
    if (text) return readmeBlurb(text);
  }
  return '';
}

/** Topics + license + homepage for a repo at ref. */
export async function repoTopicsLicense(repo: Repo, ref: string | null): Promise<{ topics: string[]; license: string | null; homepage: string }> {
  if (!ref) return { topics: [], license: null, homepage: '' };
  const man = await manifestInfo(repo, ref);
  const license = man.license ?? (await licenseFromRootFiles(repo, ref));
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
  if (await pathExists(join(repo.gitDir, 'MERGE_HEAD'))) operation = 'Merge in progress';
  else if (await pathExists(join(repo.gitDir, 'rebase-merge')) || await pathExists(join(repo.gitDir, 'rebase-apply'))) operation = 'Rebase in progress';
  else if (await pathExists(join(repo.gitDir, 'CHERRY_PICK_HEAD'))) operation = 'Cherry-pick in progress';
  else if (await pathExists(join(repo.gitDir, 'REVERT_HEAD'))) operation = 'Revert in progress';
  else if (await pathExists(join(repo.gitDir, 'BISECT_LOG'))) operation = 'Bisect in progress';
  return { shallow, partial: promisor !== undefined, lfs, sparse, hasHooks, operation };
}

/** `count-objects -vH` values (known keys plus any future keys, all strings). */
export interface CountObjectValues {
  count?: string;
  size?: string;
  'in-pack'?: string;
  packs?: string;
  'size-pack'?: string;
  'prune-packable'?: string;
  garbage?: string;
  'size-garbage'?: string;
  [key: string]: string | undefined;
}

/** count-objects -vH parsed. */
export async function countObjects(repo: Repo): Promise<CountObjectValues> {
  const r = await runGit(targetOf(repo), ['count-objects', '-vH']);
  const out: CountObjectValues = {};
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

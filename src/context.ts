/** Shared application state passed to pages (no process spawning here). */
import type { Config } from './config';
import { LruCache } from './cache';

export type RepoKind = 'normal' | 'bare' | 'worktree' | 'submodule';
export type RelationKind = 'nested' | 'submodule' | 'worktree';

/** A discovered repository. */
export interface Repo {
  id: string;
  name: string;
  kind: RepoKind;
  worktreePath: string | null;
  gitDir: string;
  commonDir: string;
  isBare: boolean;
  parentId: string | null;
  relation: RelationKind | null;
  children: string[];
  hasDashSegment: boolean;
}

/** Mutable app-wide state. */
export interface AppState {
  config: Config;
  repos: Repo[];
  byId: Map<string, Repo>;
  byWorktree: Map<string, Repo>;
  // Holds RepoSummary-shaped values only; validate via isWarmSummaryValue /
  // LruCache.getValidated before use (the summary type lives in the render
  // layer, so the cache itself stays untyped here).
  cache: LruCache<unknown>;
  fingerprintMemo: Map<string, { at: number; value: string }>;
  lastScan: Date;
  appJs: string;
  hljsJs: string;
  appCss: string;
  hljsCss: string;
  iconsSvg: string;
  // Binary font assets by served name (e.g. geist-sans.ttf), loaded in main.ts.
  // Binary font assets keyed by served name (geist-sans.ttf, geist-mono.ttf).
  fonts: Record<string, Uint8Array>;
  staticHash: string;
  meEmails: string[];
  scanCount: number;
}

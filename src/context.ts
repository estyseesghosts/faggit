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
  cache: LruCache<unknown>;
  fingerprintMemo: Map<string, { at: number; value: string }>;
  statusMemo: Map<string, { at: number; value: unknown }>;
  lastScan: Date;
  appJs: string;
  hljsJs: string;
  appCss: string;
  hljsCss: string;
  iconsSvg: string;
  staticHash: string;
  meEmails: string[];
  scanCount: number;
}

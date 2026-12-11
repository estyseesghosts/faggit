/** Invariants for the Phosphor stylesheet in src/public/app.css. Guards shape and token hygiene without snapshotting exact colours. */
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const cssPath = join(import.meta.dir, '..', 'src', 'public', 'app.css');
const rawCss = readFileSync(cssPath, 'utf8');

/** Replaces comments with spaces (keeping newlines) so commented-out code does not count and line numbers stay accurate. */
function stripComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, (comment) => comment.replace(/[^\n]/g, ' '));
}

const css = stripComments(rawCss);

function lineOf(index: number): number {
  return css.slice(0, index).split('\n').length;
}

function definedVarNames(): Set<string> {
  const names = new Set<string>();
  for (const match of css.matchAll(/(--[A-Za-z0-9_-]+)\s*:/g)) {
    names.add(match[1]);
  }
  return names;
}

function isZeroRadiusToken(token: string): boolean {
  const value = token.trim().toLowerCase();
  return value === '0' || value === '0px' || /^var\(--radius(?:\s*,\s*0(?:px)?)?\s*\)$/.test(value);
}

const REQUIRED_TOKENS: string[] = [
  '--bg',
  '--fg',
  '--muted',
  '--border',
  '--outline',
  '--frame',
  '--rose',
  '--sel-grad',
  '--action-grad',
  '--chosen-bg',
  '--chosen-fg',
  '--running',
  '--paused',
  '--failed',
  '--info',
  '--debug',
  '--heat0',
  '--heat4',
  '--graph-1',
  '--graph-8',
  '--spark',
  '--radius',
];

interface FontFace {
  family: string;
  body: string;
}

/** Normalises a font-family value so 'Geist Mono', Geist Mono, and geist-mono compare alike. */
function normalizeFamily(value: string): string {
  return value
    .trim()
    .replace(/^["']|["']$/g, '')
    .toLowerCase()
    .replace(/[\s_-]+/g, '');
}

function fontFaces(): FontFace[] {
  const faces: FontFace[] = [];
  for (const match of css.matchAll(/@font-face\s*\{([^}]*)\}/g)) {
    const body = match[1];
    const familyMatch = /font-family\s*:\s*([^;{}]+)/i.exec(body);
    if (familyMatch !== null) {
      faces.push({ family: normalizeFamily(familyMatch[1]), body });
    }
  }
  return faces;
}

describe('app.css Phosphor invariants', () => {
  test('border-radius is never pill or circle shaped, and --radius is 0', () => {
    const problems: string[] = [];
    const radiusPattern =
      /(border(?:-(?:top-left|top-right|bottom-left|bottom-right))?-radius)\s*:\s*([^;{}]+)/gi;
    for (const match of css.matchAll(radiusPattern)) {
      const property = match[1];
      const rawValue = match[2].replace(/\s*!important\s*$/i, '').trim();
      const tokens = rawValue.split(/[\s/]+/).filter((token) => token !== '');
      const isAllowed =
        isZeroRadiusToken(rawValue) || tokens.every((token) => isZeroRadiusToken(token));
      if (!isAllowed) {
        problems.push(`line ${lineOf(match.index ?? 0)}: ${property}:${rawValue}`);
      }
    }
    const radiusDefinitions = [...css.matchAll(/--radius\s*:\s*([^;{}]+)/g)];
    if (radiusDefinitions.length === 0) {
      problems.push('--radius is not defined anywhere');
    }
    for (const match of radiusDefinitions) {
      const value = match[1].replace(/\s*!important\s*$/i, '').trim().toLowerCase();
      if (value !== '0' && value !== '0px') {
        problems.push(`line ${lineOf(match.index ?? 0)}: --radius:${match[1].trim()} is not 0/0px`);
      }
    }
    expect(
      problems,
      [
        'Phosphor uses square corners: every border-radius must be 0, 0px, or var(--radius), and --radius itself must be defined as 0/0px.',
        'Offenders (replace pill/circle radii such as 20px or 50% with border-radius:0 or border-radius:var(--radius)):',
        ...problems,
      ].join('\n'),
    ).toEqual([]);
  });

  test('text is never upper-cased', () => {
    const offenders = [...css.matchAll(/text-transform\s*:\s*uppercase\b/gi)].map(
      (match) => `line ${lineOf(match.index ?? 0)}: text-transform:${match[0].split(':')[1].trim()}`,
    );
    expect(
      offenders,
      [
        'The Phosphor design never upper-cases text: remove text-transform:uppercase.',
        'Offenders (use weight, size, or --muted colour for hierarchy instead):',
        ...offenders,
      ].join('\n'),
    ).toEqual([]);
  });

  test('every var(--name) used is defined somewhere in the file', () => {
    const defined = definedVarNames();
    const used = new Set<string>();
    for (const match of css.matchAll(/var\(\s*(--[A-Za-z0-9_-]+)/g)) {
      used.add(match[1]);
    }
    const undefinedNames = [...used].filter((name) => !defined.has(name)).sort();
    expect(
      undefinedNames,
      [
        `Undefined CSS variables used in app.css: ${undefinedNames.join(', ') || '(none)'}.`,
        'Define each one (for example --name:value in :root and in the theme blocks), or remove/replace the var(...) use.',
      ].join('\n'),
    ).toEqual([]);
  });

  test('required Phosphor tokens are all defined', () => {
    const defined = definedVarNames();
    const missing = REQUIRED_TOKENS.filter((name) => !defined.has(name));
    expect(
      missing,
      [
        `Missing required Phosphor tokens: ${missing.join(', ') || '(none)'}.`,
        'Define each missing token (for example --name:value in :root, overriding it in the dark/light theme blocks as needed) so themed components can rely on it.',
      ].join('\n'),
    ).toEqual([]);
  });

  test('@font-face provides Geist and Geist Mono from the vendored static files', () => {
    const faces = fontFaces();
    const geist = faces.find((face) => face.family === 'geist');
    expect(
      geist,
      "No @font-face for 'Geist' in app.css: add one, for example @font-face{font-family:'Geist';src:url(/_/static/geist-sans.ttf)}.",
    ).toBeDefined();
    expect(
      geist?.body ?? '',
      "The 'Geist' @font-face must reference /_/static/geist-sans.ttf: fix its src url(...) to point at the vendored file served there.",
    ).toContain('/_/static/geist-sans.ttf');
    const geistMono = faces.find((face) => face.family === 'geistmono');
    expect(
      geistMono,
      "No @font-face for 'Geist Mono' in app.css: add one, for example @font-face{font-family:'Geist Mono';src:url(/_/static/geist-mono.ttf)}.",
    ).toBeDefined();
    expect(
      geistMono?.body ?? '',
      "The 'Geist Mono' @font-face must reference /_/static/geist-mono.ttf: fix its src url(...) to point at the vendored file served there.",
    ).toContain('/_/static/geist-mono.ttf');
  });

  test('legacy grey fills --box and --pill are no longer used', () => {
    const offenders = [...css.matchAll(/var\(\s*(--(?:box|pill))(?![A-Za-z0-9_-])/g)].map(
      (match) => `line ${lineOf(match.index ?? 0)}: var(${match[1]})`,
    );
    expect(
      offenders,
      [
        'Legacy grey-fill tokens must not be used in the Phosphor design: no var(--box) and no var(--pill).',
        'Offenders (use --border/--frame for outlines and framed panels, and --bg/--fg or the semantic tokens instead of grey fills):',
        ...offenders,
      ].join('\n'),
    ).toEqual([]);
  });

  test('both theme mechanisms are present: media query and data-theme blocks', () => {
    expect(
      /@media[^{]*prefers-color-scheme\s*:\s*dark/i.test(css),
      'app.css needs a dark media query: add @media (prefers-color-scheme:dark){...} so the OS colour scheme can select the dark theme when no explicit theme is chosen.',
    ).toBe(true);
    expect(
      /html\s*\[\s*data-theme\s*=\s*["']?dark["']?\s*\]/i.test(css),
      'app.css needs an explicit dark theme block: add html[data-theme="dark"]{...} defining the dark token values.',
    ).toBe(true);
    expect(
      /html\s*\[\s*data-theme\s*=\s*["']?light["']?\s*\]/i.test(css),
      'app.css needs an explicit light theme block: add html[data-theme="light"]{...} defining the light token values.',
    ).toBe(true);
  });
});

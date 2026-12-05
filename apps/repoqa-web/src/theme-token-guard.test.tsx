/**
 * B2 — on-accent / scrim semantic-role guard.
 *
 * Three regressions are locked here:
 * 1. every theme defines the on-* text roles and a theme-aware scrim, and the
 *    Tailwind config exposes them;
 * 2. text/background pairings are numerically checked (CTA >= 4.5:1, the
 *    disabled-tier success/danger pairs >= 3:1), and the scrim never sits
 *    brighter than the dialog surface it dims;
 * 3. no source file puts `text-white` over a semantic fill or reaches back to
 *    `bg-ink/xx` for an overlay. Solid `bg-ink` (the SubgraphPanel status dot)
 *    is intentionally not a scrim and stays allowed.
 *
 * Raw source text comes from Vite's compile-time glob/`?raw` imports. The two
 * CSS/JS config files are read with node:fs because Vitest stubs CSS imports
 * even with `?raw`; the single ts-expect-error below is the package's missing
 * @types/node (the adjacent node-land guards live in tsconfig's exclude list,
 * which is outside B2's allowed paths).
 */
import { describe, expect, it } from 'vitest';
// @ts-expect-error -- test runs in Node under Vitest; this package omits @types/node.
import { readFileSync } from 'node:fs';

const appRoot = (globalThis as unknown as { process: { cwd(): string } }).process.cwd();
const indexCss = readFileSync(`${appRoot}/src/index.css`, 'utf8');
const tailwindConfig = readFileSync(`${appRoot}/tailwind.config.js`, 'utf8');

type Rgb = [number, number, number];
type ThemeTokens = Record<string, Rgb>;

const SOURCE_FILES = import.meta.glob<string>('./**/*.{ts,tsx}', {
  query: '?raw',
  import: 'default',
  eager: true
});

const REQUIRED_ROLES = [
  'canvas',
  'surface',
  'ink',
  'accent',
  'success',
  'danger',
  'on-accent',
  'on-success',
  'on-danger',
  'scrim'
] as const;

function parseThemeTokens(selector: string): ThemeTokens {
  const start = indexCss.indexOf(selector);
  if (start < 0) throw new Error(`theme block not found: ${selector}`);
  const open = indexCss.indexOf('{', start);
  const close = indexCss.indexOf('}', open);
  const block = indexCss.slice(open + 1, close);
  const tokens: ThemeTokens = {};
  for (const match of block.matchAll(/--color-([a-z-]+):\s*(\d+)\s+(\d+)\s+(\d+);/g)) {
    tokens[match[1]] = [Number(match[2]), Number(match[3]), Number(match[4])];
  }
  return tokens;
}

const THEMES = {
  clean: parseThemeTokens(':root,'),
  cyber: parseThemeTokens("[data-theme='cyber']")
};

function channel(value: number): number {
  const s = value / 255;
  return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
}

function luminance([r, g, b]: Rgb): number {
  return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b);
}

function contrast(a: Rgb, b: Rgb): number {
  const la = luminance(a);
  const lb = luminance(b);
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
}

function over(fg: Rgb, bg: Rgb, alpha: number): Rgb {
  return fg.map((value, index) => value * alpha + bg[index] * (1 - alpha)) as Rgb;
}

function scanSource(relPath: string, source: string): string[] {
  const offenders: string[] = [];
  source.split(/\r?\n/).forEach((line, index) => {
    if (line.includes('text-white')) offenders.push(`${relPath}:${index + 1} text-white`);
    if (line.includes('bg-ink/')) offenders.push(`${relPath}:${index + 1} bg-ink/`);
  });
  return offenders;
}

describe('B2 theme token guard', () => {
  it('defines every semantic role in both themes and exposes it to Tailwind', () => {
    for (const [themeName, tokens] of Object.entries(THEMES)) {
      for (const role of REQUIRED_ROLES) {
        expect(tokens[role], `${themeName} is missing --color-${role}`).toBeDefined();
      }
    }
    for (const key of ['on-accent', 'on-success', 'on-danger']) {
      expect(tailwindConfig, `tailwind is missing ${key}`).toMatch(
        new RegExp(`['"]${key}['"]\\s*:`)
      );
      expect(tailwindConfig).toContain(`--color-${key}`);
    }
    expect(tailwindConfig).toMatch(/^\s*scrim\s*:/m);
    expect(tailwindConfig).toContain('--color-scrim');
  });

  it('keeps primary CTA pairings >= 4.5:1 and the disabled tier >= 3:1', () => {
    for (const [themeName, tokens] of Object.entries(THEMES)) {
      expect(
        contrast(tokens['on-accent'], tokens.accent),
        `${themeName} on-accent/accent`
      ).toBeGreaterThanOrEqual(4.5);
      for (const role of ['success', 'danger']) {
        expect(
          contrast(tokens[`on-${role}`], tokens[role]),
          `${themeName} on-${role}/${role}`
        ).toBeGreaterThanOrEqual(3);
      }
    }
  });

  it('dims with a theme-aware scrim that stays darker than the dialog surface', () => {
    expect(THEMES.clean.scrim).toEqual(THEMES.clean.ink);
    expect(THEMES.cyber.scrim).not.toEqual(THEMES.cyber.ink);
    for (const [themeName, tokens] of Object.entries(THEMES)) {
      const surfaceLuminance = luminance(tokens.surface);
      for (const alpha of [0.3, 0.4]) {
        const composite = over(tokens.scrim, tokens.canvas, alpha);
        expect(
          luminance(composite),
          `${themeName} scrim/${alpha} must stay darker than surface`
        ).toBeLessThan(surfaceLuminance);
      }
    }
  });

  it('has no text-white or bg-ink/xx left in shipped source', () => {
    const offenders: string[] = [];
    let scanned = 0;
    for (const [path, source] of Object.entries(SOURCE_FILES)) {
      if (path.includes('.test.')) continue;
      scanned += 1;
      offenders.push(...scanSource(path, source));
    }
    expect(scanned).toBeGreaterThan(30);
    expect(offenders).toEqual([]);
  });

  it('scanner is sensitive to both regression shapes', () => {
    expect(scanSource('synthetic.tsx', 'className="bg-accent text-white"')).toHaveLength(1);
    expect(scanSource('synthetic.tsx', 'className="fixed inset-0 bg-ink/40"')).toHaveLength(1);
    expect(scanSource('synthetic.tsx', 'className="rounded-full bg-ink"')).toEqual([]);
  });
});

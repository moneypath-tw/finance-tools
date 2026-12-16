// Visual-spec scanner for shared/style.css. Rules come from docs/視覺設計規格.md (the spec lists the same values).
// Usage: node tests/visual-scan.mjs [--write-baseline]
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const cssPath = path.join(root, 'shared/style.css');
export const baselinePath = path.join(root, 'tests/visual-baseline.json');

// Allowed values per property. Anything else is a violation (ratcheted by the baseline).
export const SPEC = {
  'font-size': ['0.75rem', '0.875rem', '1rem', '1.125rem', '1.25rem', '1.5rem'],
  'font-weight': ['400', '700'],
  'border-radius': ['var(--radius)', 'var(--radius-sm)', '999px', '50%', '0'],
  gap: ['0', '4px', '8px', '12px', '16px'],
  'line-height': ['1.5', '1.6'],
  'min-height': ['0', '36px', '40px', '44px', '100vh']
};
// Relative sizes keep proportion to their parent, so they are not a new step on the scale.
const RELATIVE_FONT = /^(\d*\.?\d+em|inherit|smaller|larger)$/;
const COLOR_LITERAL = /#[0-9a-fA-F]{3,8}\b|rgba?\([^)]*\)/g;
const COLOR_PROPS = new Set(['color', 'background', 'background-color', 'border', 'border-color', 'border-top', 'border-bottom',
  'border-left', 'border-right', 'box-shadow', 'outline', 'outline-color', 'fill', 'stroke', 'caret-color', 'text-decoration-color']);

export function readCss() { return fs.readFileSync(cssPath, 'utf8').replace(/\/\*[\s\S]*?\*\//g, ''); }

export function declarations(css = readCss()) {
  const out = [];
  const re = /([a-z-]+)\s*:\s*([^;{}]+)(?=[;}])/gi;
  for (const m of css.matchAll(re)) out.push([m[1].toLowerCase(), m[2].trim().replace(/\s*!important$/, '')]);
  return out;
}

// key -> count. A key is `rule:value`; the baseline may only shrink.
export function scanVisual(css = readCss()) {
  const found = {};
  const add = (k) => { found[k] = (found[k] ?? 0) + 1; };
  for (const [prop, value] of declarations(css)) {
    if (prop.startsWith('--')) continue;
    if (prop in SPEC) {
      const parts = prop === 'gap' ? value.split(/\s+/) : [value];
      for (const v of parts) {
        if (SPEC[prop].includes(v)) continue;
        if (prop === 'font-size' && RELATIVE_FONT.test(v)) continue;
        add(`${prop}:${v}`);
      }
    }
    if (COLOR_PROPS.has(prop)) for (const lit of value.match(COLOR_LITERAL) ?? []) add(`color-literal:${lit.toLowerCase()}`);
  }
  return found;
}

// --- contrast (WCAG 2.x relative luminance) ---
const lum = (hex) => {
  const n = parseInt(hex.slice(1), 16);
  const c = [(n >> 16) & 255, (n >> 8) & 255, n & 255].map((v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; });
  return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
};
export const contrast = (a, b) => { const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05); };

export function themeVars(css = readCss()) {
  const vars = (block) => Object.fromEntries([...block.matchAll(/(--[a-z-]+)\s*:\s*(#[0-9a-fA-F]{6})\b/g)].map((m) => [m[1], m[2]]));
  const light = vars(css.match(/:root\s*\{[^}]*\}/)[0]);
  const darkBlock = css.match(/prefers-color-scheme:\s*dark\)\s*\{\s*:root\s*\{[^}]*\}/)[0];
  return { light, dark: { ...light, ...vars(darkBlock) } };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const found = scanVisual();
  if (process.argv.includes('--write-baseline')) {
    fs.writeFileSync(baselinePath, JSON.stringify(Object.fromEntries(Object.entries(found).sort()), null, 2) + '\n');
    console.log(`baseline: ${Object.keys(found).length} 種、共 ${Object.values(found).reduce((a, b) => a + b, 0)} 處`);
  } else for (const [k, n] of Object.entries(found).sort()) console.log(`${n}\t${k}`);
}

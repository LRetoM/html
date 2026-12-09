#!/usr/bin/env node
/**
 * Sets the app version everywhere it matters for caching:
 *   - APP_VERSION in src/js/config.js (shown in the header)
 *   - `?v=<version>` on every local module import and on the CSS/JS links in index.html
 *
 * Static hosts (e.g. GitHub Pages) let browsers cache files for a while. Without a version in the
 * URLs a phone can run a mix of old and new modules right after a deploy. Run this before every push:
 *
 *   node tools/bump-version.mjs 0.5.2
 */
import { readFileSync, writeFileSync, readdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const version = process.argv[2];
if (!/^\d+\.\d+\.\d+$/.test(version || '')) {
  console.error('Usage: node tools/bump-version.mjs <major.minor.patch>');
  process.exit(1);
}

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const jsDir = join(root, 'src/js');
const changed = [];

const update = (file, fn) => {
  const before = readFileSync(file, 'utf8');
  const after = fn(before);
  if (after !== before) { writeFileSync(file, after); changed.push(file.slice(root.length + 1)); }
};

// local imports:  from './x.js'  /  from './x.js?v=1.2.3'
const IMPORT_RE = /(from\s+['"]\.\/[\w-]+\.js)(?:\?v=[\d.]+)?(['"])/g;
for (const name of readdirSync(jsDir).filter(f => f.endsWith('.js'))) {
  update(join(jsDir, name), src => {
    let out = src.replace(IMPORT_RE, `$1?v=${version}$2`);
    if (name === 'config.js') out = out.replace(/(APP_VERSION = ')[\d.]+(')/, `$1${version}$2`);
    return out;
  });
}

update(join(root, 'index.html'), html => html
  .replace(/(src\/css\/main\.css)(?:\?v=[\d.]+)?/, `$1?v=${version}`)
  .replace(/(src\/js\/main\.js)(?:\?v=[\d.]+)?/, `$1?v=${version}`));

console.log(`Version ${version}` + (changed.length ? ` – updated:\n  ${changed.join('\n  ')}` : ' – nothing to change'));

import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const output = path.resolve('output');
const site = path.resolve('node_modules', '.cache', 'pagefind', 'site');

// Preserve the final URLs, including app pages copied during finalization.
function copyPages(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const file = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (dir !== output || entry.name !== 'pagefind') copyPages(file);
    } else if (entry.isFile() && entry.name.endsWith('.html')) {
      const target = path.join(site, path.relative(output, file));
      const html = readFileSync(file, 'utf8');
      // Keep alt text, captions and inline SVGs. Drop only embedded image sources.
      const lean = html.replace(/\s+src=["']data:image\/[^"']*;base64,[^"']*["']/gi, '');
      mkdirSync(path.dirname(target), { recursive: true });
      writeFileSync(target, lean);
      pages++;
    }
  }
}

// Remove stale routes from previous builds before indexing.
let pages = 0;
rmSync(site, { recursive: true, force: true });
copyPages(output);
console.log(`Prepared ${pages} HTML pages for Pagefind.`);

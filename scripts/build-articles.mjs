import { execFile, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { isDeepStrictEqual, promisify } from 'node:util';
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const root = process.cwd();
const blogDir = path.join(root, 'blog');
const generatedDir = path.join(root, 'src', 'generated');
const articlesDir = path.join(generatedDir, 'articles');
const cacheDir = path.join(root, 'node_modules', '.cache');
const pdfDir = path.join(cacheDir, 'pdfs');
const tmpDir = path.join(cacheDir, 'articles');
const snapshotDir = path.join(cacheDir, 'sources');
const manifestPath = path.join(snapshotDir, 'blog', 'folders.json');
const legacyManifestPath = path.join(tmpDir, 'folders.json');
const incremental = !process.argv.includes('--no-incremental');
const assetDir = path.join(root, 'asset');
const pagesDir = path.join(root, 'src', 'pages');
const appDir = path.join(root, 'app');
const localTypstCandidates = [
  path.join(root, '.tools', 'typst', 'typst.exe'),
  path.join(root, '.tools', 'typst', 'typst-x86_64-pc-windows-msvc', 'typst.exe'),
];
const localTypst = localTypstCandidates.find(existsSync);
const typstBin = localTypst || 'typst';
const execFileAsync = promisify(execFile);

function hasTypst() {
  try {
    execFileSync(typstBin, ['--version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

function findSourceFiles(dir, includeBibliographies = false, out = []) {
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      findSourceFiles(full, includeBibliographies, out);
    } else if (entry.name.endsWith('.typ') || (includeBibliographies && /\.bib$/i.test(entry.name))) {
      out.push(full);
    }
  }
  return out;
}

function parseMetadata(source) {
  const meta = { title: null, summary: '', tags: [], category: null, htmlHeads: [] };
  const lines = source.split(/\r?\n/).slice(0, 30);
  for (const line of lines) {
    const match = line.match(/^\s*\/\/\s*(title|summary|tags|category|html-heads)\s*:\s*(.+?)\s*$/i);
    if (!match) continue;
    const key = match[1].toLowerCase();
    const value = match[2].trim();
    if (key === 'tags') {
      meta.tags = value.split(',').map((tag) => tag.trim()).filter(Boolean);
    } else if (key === 'html-heads') {
      meta.htmlHeads = value.split(',').map((head) => head.trim()).filter(Boolean);
    } else if (key === 'category') {
      meta.category = value;
    } else {
      meta[key] = value;
    }
  }
  return meta;
}

function extractFragment(html) {
  const styles = [...html.matchAll(/<style[\s\S]*?<\/style>/gi)].map((m) => m[0]).join('\n');
  const bodyMatch = html.match(/<body[^>]*>([\s\S]*?)<\/body>/i);
  const body = bodyMatch ? bodyMatch[1] : html;
  return `${styles}\n${body}`;
}

function normalizeRoutePath(route) {
  if (route === '/') return route;
  return route.endsWith('/') ? route.slice(0, -1) : route;
}

function decodeRoutePath(route) {
  try {
    return decodeURIComponent(route);
  } catch {
    return route;
  }
}

function decodeHtmlAttribute(value) {
  return value.replace(
    /&(?:#(\d+)|#x([\da-f]+)|amp|quot|apos|lt|gt);/gi,
    (entity, decimal, hexadecimal) => {
      if (decimal) return String.fromCodePoint(Number(decimal));
      if (hexadecimal) return String.fromCodePoint(Number.parseInt(hexadecimal, 16));
      return {
        '&amp;': '&',
        '&quot;': '"',
        '&apos;': "'",
        '&lt;': '<',
        '&gt;': '>',
      }[entity.toLowerCase()];
    },
  );
}

function extractLocalHrefs(fragment) {
  const hrefs = [];
  for (const match of fragment.matchAll(/<a\b[^>]*>/gi)) {
    const href = match[0].match(/\s+href\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i);
    if (href) hrefs.push(decodeHtmlAttribute(href[1] ?? href[2] ?? href[3] ?? ''));
  }
  return hrefs;
}

function collectStaticPageRoutes(dir, routes = new Set(), base = dir) {
  if (!existsSync(dir)) return routes;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      collectStaticPageRoutes(full, routes, base);
      continue;
    }

    const extension = path.extname(entry.name);
    if (!['.astro', '.html', '.md', '.mdx'].includes(extension)) continue;
    const relative = path.relative(base, full).slice(0, -extension.length);
    const parts = relative.split(path.sep);
    if (parts.at(-1) === 'index') parts.pop();
    if (parts.some((part) => part.includes('['))) continue;
    routes.add(normalizeRoutePath(`/${parts.join('/')}${parts.length > 0 ? '/' : ''}`));
  }
  return routes;
}

function collectRouteTargets(tasks, entries) {
  const routes = collectStaticPageRoutes(pagesDir);
  routes.add('/');

  for (const task of tasks) {
    routes.add(normalizeRoutePath(`/${task.lang}/posts/${task.date}/${task.name}/`));
    routes.add(normalizeRoutePath(`/pdf/${task.id}.pdf`));
  }

  for (const entry of entries) {
    routes.add(normalizeRoutePath(`/${entry.lang}/`));
    for (const tag of entry.tags ?? []) {
      routes.add(normalizeRoutePath(`/${entry.lang}/tag/${tag}/`));
    }
    if (entry.category) {
      routes.add(normalizeRoutePath(`/${entry.lang}/category/${entry.category}/`));
    }
  }

  if (existsSync(appDir)) {
    for (const entry of readdirSync(appDir, { withFileTypes: true })) {
      if (entry.isDirectory()) routes.add(normalizeRoutePath(`/app/${entry.name}/`));
    }
  }

  return routes;
}

function isPublicAsset(route) {
  if (!route.startsWith('/')) return false;
  const candidate = path.resolve(assetDir, route.slice(1));
  if (candidate !== assetDir && !candidate.startsWith(assetDir + path.sep)) return false;
  return existsSync(candidate);
}

function validateLocalLinks(tasks, entries) {
  const routes = collectRouteTargets(tasks, entries);
  let checked = 0;
  let invalid = 0;

  for (const task of tasks) {
    const fragment = readFileSync(path.join(articlesDir, `${task.id}.html`), 'utf-8');
    const baseUrl = new URL(`https://mqcreaple.local/${task.lang}/posts/${task.date}/${task.name}/`);

    for (const href of extractLocalHrefs(fragment)) {
      if (href === '') continue;

      let target;
      try {
        target = new URL(href, baseUrl);
      } catch {
        invalid += 1;
        console.warn(`[link-check] ${task.id}: invalid local hyperlink "${href}"`);
        continue;
      }

      if (target.hostname !== baseUrl.hostname) continue;
      checked += 1;

      const route = normalizeRoutePath(decodeRoutePath(target.pathname));
      if (routes.has(route) || isPublicAsset(route)) continue;

      invalid += 1;
      console.warn(
        `[link-check] ${task.id}: invalid local hyperlink "${href}" (resolved to "${route}")`,
      );
    }
  }

  if (invalid > 0) {
    console.warn(`[link-check] Found ${invalid} invalid local hyperlink(s) in ${checked} checked.`);
  } else {
    console.log(`[link-check] Checked ${checked} local hyperlink(s); all targets are valid.`);
  }
}

async function compile(file, out, args) {
  try {
    await execFileAsync(
      typstBin,
      ['compile', file, out, ...args, '--root', root],
      { maxBuffer: 64 * 1024 * 1024 },
    );
  } catch (err) {
    const text = (err.stderr ?? '').toString().trim();
    console.error(`Typst failed for ${path.relative(root, file)}:`);
    if (text) console.error(text);
    throw err;
  }
}

async function mapLimit(items, limit, fn) {
  const results = new Array(items.length);
  let next = 0;
  async function worker() {
    while (next < items.length) {
      const i = next++;
      results[i] = await fn(items[i], i);
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, () => worker()));
  return results;
}

if (!hasTypst()) {
  console.error('Typst CLI not found. Install Typst 0.13+ first (see README.md).');
  process.exit(1);
}

if (!existsSync(blogDir)) throw new Error('Missing blog/ directory.');
const oldSnapshots = path.join(tmpDir, 'sources');
if (!existsSync(snapshotDir) && existsSync(oldSnapshots)) {
  renameSync(oldSnapshots, snapshotDir);
}
const files = findSourceFiles(blogDir);
const sources = new Map();

function loadSource(file) {
  if (sources.has(file)) return sources.get(file);
  const snapshot = path.join(snapshotDir, path.relative(root, file));
  const bytes = readFileSync(file);
  const text = file.endsWith('.typ') ? bytes.toString('utf8') : '';
  const changed = !incremental || !existsSync(snapshot) || !bytes.equals(readFileSync(snapshot));
  const dependencies = [];
  for (const [, specifier] of text.matchAll(/\b(?:import|include)\s+"([^"]+\.typ)"/g)) {
    const target = specifier.startsWith('/')
      ? path.resolve(root, specifier.slice(1))
      : path.resolve(path.dirname(file), specifier);
    if (target.startsWith(root + path.sep)) dependencies.push(target);
  }
  const source = { snapshot, bytes, text, changed, dependencies };
  sources.set(file, source);
  return source;
}

function needsCompile(file, seen = new Set()) {
  if (seen.has(file)) return false;
  seen.add(file);
  if (!existsSync(file)) return true;
  const source = loadSource(file);
  // Visit every dependency so a cold build snapshots shared templates too.
  let changed = source.changed;
  for (const dependency of source.dependencies) {
    if (needsCompile(dependency, seen)) changed = true;
  }
  return changed;
}

const previousManifest = existsSync(manifestPath) ? manifestPath : legacyManifestPath;
const previousFolders = incremental && existsSync(previousManifest)
  ? JSON.parse(readFileSync(previousManifest, 'utf8'))
  : {};
const folders = Object.create(null);
const changedFolders = new Set();

function folderChanged(lang, date) {
  const dates = folders[lang] ??= Object.create(null);
  const dir = path.join(blogDir, lang, date);
  if (dates[date]) return changedFolders.has(dir);

  const summaries = new Map();
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const file = path.join(dir, entry.name);
    if (entry.name.endsWith('.typ') || /\.bib$/i.test(entry.name)) {
      // Record membership here, but compare the existing raw snapshots only once.
      summaries.set(entry.name, path.extname(entry.name).slice(1));
      if (loadSource(file).changed) changedFolders.add(dir);
    } else {
      const { size, mtimeNs, ctimeNs } = statSync(file, { bigint: true });
      const summary = size <= 512n * 1024n
        ? createHash('sha256').update(readFileSync(file)).digest('hex')
        : `${size}:${mtimeNs}:${ctimeNs}`;
      summaries.set(entry.name, summary);
    }
  }
  dates[date] = Object.fromEntries(summaries);
  // Accept the old flat path keys during migration.
  const previous = previousFolders[lang]?.[date] ?? previousFolders[path.join(lang, date)];
  if (!isDeepStrictEqual(dates[date], previous)) {
    changedFolders.add(dir);
  }
  return changedFolders.has(dir);
}

mkdirSync(articlesDir, { recursive: true });
mkdirSync(pdfDir, { recursive: true });
mkdirSync(tmpDir, { recursive: true });

const tasks = [];
for (const file of files) {
  const rel = path.relative(blogDir, file);
  const parts = rel.split(path.sep);
  if (parts.length < 3) {
    continue;
  }

  const [lang, date, nameFile] = parts;
  const name = nameFile.replace(/\.typ$/i, '');
  const id = `${lang}-${date}-${name}`;
  const resourcesChanged = folderChanged(lang, date);
  tasks.push({
    file,
    id,
    lang,
    date,
    name,
    meta: parseMetadata(loadSource(file).text),
    rebuild: needsCompile(file)
      || resourcesChanged
      || !existsSync(path.join(articlesDir, `${id}.html`))
      || !existsSync(path.join(pdfDir, `${id}.pdf`)),
  });
}

const concurrency = Math.max(
  1,
  os.availableParallelism ? os.availableParallelism() : os.cpus().length,
);

const pending = tasks.filter((task) => task.rebuild);
// A failed or interrupted compile may leave a partially updated output pair.
for (const task of pending) {
  rmSync(sources.get(task.file).snapshot, { force: true });
}
const compiles = pending.flatMap((task) => [
  {
    task,
    out: path.join(tmpDir, `${task.id}.html`),
    args: ['--format', 'html', '--features', 'html', '--input', 'format=html'],
  },
  {
    task,
    out: path.join(pdfDir, `${task.id}.pdf`),
    args: ['--format', 'pdf', '--features', 'html'],
  },
]);

await mapLimit(compiles, concurrency, ({ task, out, args }) => compile(task.file, out, args));

const entries = [];
for (const task of tasks) {
  const title = task.meta.title || task.name.replace(/-/g, ' ');
  if (task.rebuild) {
    const fragment = extractFragment(readFileSync(path.join(tmpDir, `${task.id}.html`), 'utf-8'));
    writeFileSync(path.join(articlesDir, `${task.id}.html`), fragment, 'utf-8');
  }
  entries.push({
    id: task.id,
    lang: task.lang,
    date: task.date,
    name: task.name,
    title,
    summary: task.meta.summary,
    tags: task.meta.tags,
    category: task.meta.category || 'tech',
    htmlHeads: task.meta.htmlHeads,
    pdf: `/pdf/${task.id}.pdf`,
  });
}

entries.sort((a, b) => b.date.localeCompare(a.date) || a.lang.localeCompare(b.lang));
writeFileSync(path.join(generatedDir, 'index.json'), JSON.stringify(entries, null, 2), 'utf-8');
const ids = new Set(tasks.map((task) => task.id));
for (const [dir, ext] of [[articlesDir, '.html'], [pdfDir, '.pdf'], [tmpDir, '.html']]) {
  for (const file of readdirSync(dir)) {
    if (file.endsWith(ext) && !ids.has(path.basename(file, ext))) {
      rmSync(path.join(dir, file));
    }
  }
}
const snapshots = new Set([...sources.values()].map((source) => source.snapshot));
for (const file of findSourceFiles(snapshotDir, true)) {
  if (!snapshots.has(file)) rmSync(file);
}
for (const { snapshot, bytes, changed } of sources.values()) {
  if (changed || !existsSync(snapshot)) {
    mkdirSync(path.dirname(snapshot), { recursive: true });
    writeFileSync(snapshot, bytes);
  }
}
mkdirSync(path.dirname(manifestPath), { recursive: true });
writeFileSync(`${manifestPath}.tmp`, JSON.stringify(folders, null, 2));
renameSync(`${manifestPath}.tmp`, manifestPath);
rmSync(legacyManifestPath, { force: true });
console.log(`Built ${pending.length} article(s), reused ${tasks.length - pending.length}.`);

try {
  validateLocalLinks(tasks, entries);
} catch (err) {
  const message = err instanceof Error ? err.message : String(err);
  console.warn(`[link-check] Skipped because the checker failed: ${message}`);
}

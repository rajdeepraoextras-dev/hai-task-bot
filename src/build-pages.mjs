/**
 * Writes the static GitHub Pages build of the dashboard.
 *
 *   npm run build-pages -- <outDir>      (default: dist/pages)
 *
 * Output: index.html (the dashboard in static mode: it learns the bot's
 * current origin from endpoint.json next to it and sends the access token as a
 * header), a placeholder endpoint.json if none exists, and .nojekyll so Pages
 * serves the files as-is. Commit the output to the Pages repo; the bot keeps
 * endpoint.json current on its own (see lib/pages.mjs).
 */
import { mkdir, writeFile, access } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { renderPage } from './lib/dashboard-page.mjs';

export async function buildPages(outDir) {
  const out = path.resolve(outDir || 'dist/pages');
  await mkdir(out, { recursive: true });
  await writeFile(path.join(out, 'index.html'), renderPage({ mode: 'static' }));
  const ep = path.join(out, 'endpoint.json');
  try {
    await access(ep);
  } catch {
    await writeFile(ep, JSON.stringify({ url: '', at: 0, updated: null }, null, 2) + '\n');
  }
  await writeFile(path.join(out, '.nojekyll'), '');
  return out;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  buildPages(process.argv[2]).then(
    (out) => console.log(`wrote ${path.join(out, 'index.html')}`),
    (e) => {
      console.error(String(e?.stack || e));
      process.exit(1);
    },
  );
}

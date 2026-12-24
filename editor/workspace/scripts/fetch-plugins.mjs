// Downloads the VS Code built-in extensions the Workspace editor bundles (plugins.json, next to
// package.json), checks each against its pinned SHA-256, and unpacks it into plugins/<id>/, where
// the editor server loads it (--plugins=local-dir:...).
//
// Downloads are cached under $AEL_ROOT/.cache/editor-plugins (or the checkout's .cache when
// AEL_ROOT is not set), so a rebuild does not fetch again. A cached file is checked again before use.
//
//   node scripts/fetch-plugins.mjs [--offline]
//
// --offline fails instead of downloading anything that is not cached.
import fs from 'node:fs';
import path from 'node:path';
import { cached, cacheRoot, hashFile, repoRoot, unzip, workspaceDir } from './common.mjs';

const manifest = JSON.parse(fs.readFileSync(path.join(workspaceDir, 'plugins.json'), 'utf8'));
const cacheDir = path.join(cacheRoot, 'editor-plugins', manifest.source.tag);
const outDir = path.join(workspaceDir, 'plugins');
const offline = process.argv.includes('--offline');

fs.rmSync(outDir, { recursive: true, force: true });
fs.mkdirSync(outDir, { recursive: true });
let downloaded = 0;
for (const plugin of manifest.plugins) {
  const { file, fetched } = await cached({
    dir: cacheDir,
    name: plugin.asset,
    url: `https://github.com/${manifest.source.repo}/releases/download/${manifest.source.tag}/${plugin.asset}`,
    check: (f) => hashFile(f) === plugin.sha256,
    offline,
  });
  if (fetched) downloaded++;
  await unzip(file, path.join(outDir, plugin.id));
}
console.log(`${manifest.plugins.length} plugins in ${path.relative(repoRoot, outDir)} (${downloaded} downloaded, the rest from the cache)`);

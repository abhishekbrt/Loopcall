// Generate the browser vendor bundle from the installed dependency:
//   node_modules/livekit-client/dist/livekit-client.esm.mjs
//     -> public/vendor/livekit-client.esm.mjs
// public/vendor/ is gitignored (generated, never committed or hand-edited).
// Runs automatically via the npm `prepare` script on install, can also be
// run explicitly (`npm run build:vendor`), and the Dockerfile runs it as
// an explicit step so image builds never depend on lifecycle-hook behavior.
import { copyFileSync, mkdirSync, statSync, existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const src = path.join(root, 'node_modules', 'livekit-client', 'dist', 'livekit-client.esm.mjs');
const destDir = path.join(root, 'public', 'vendor');
const dest = path.join(destDir, 'livekit-client.esm.mjs');

if (!existsSync(src)) {
  console.error(
    `prepare-vendor: source not found: ${src}\n`
    + 'Run `npm install` first (it installs livekit-client and then runs this script via `prepare`).',
  );
  process.exit(1);
}

mkdirSync(destDir, { recursive: true });
copyFileSync(src, dest);
const srcSize = statSync(src).size;
const destSize = statSync(dest).size;
console.log(`prepare-vendor: copied ${src} (${srcSize} B) -> ${dest} (${destSize} B)`);
if (srcSize !== destSize) {
  console.error('prepare-vendor: size mismatch after copy');
  process.exit(1);
}

// Packs addon/ into dist/sieve-buddy-<version>.xpi, the GitHub build, and into
// dist/sieve-buddy-<version>-atn.xpi without update_url for
// addons.thunderbird.net, which delivers its own updates. Points updates.json,
// the GitHub build's update_url, at that version's release asset.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const addon = path.join(root, 'addon');
const dist = path.join(root, 'dist');
const manifest = JSON.parse(fs.readFileSync(path.join(addon, 'manifest.json'), 'utf8'));
const { version } = manifest;
const { id, update_url, ...gecko } = manifest.browser_specific_settings.gecko;

const update = {
  version,
  update_link: `${manifest.homepage_url}/releases/download/v${version}/sieve-buddy-${version}.xpi`,
  applications: { gecko },
};
fs.writeFileSync(path.join(root, 'updates.json'), JSON.stringify({ addons: { [id]: { updates: [update] } } }, null, 2) + '\n');

function pack(dir, name) {
  const out = path.join(dist, name);
  fs.rmSync(out, { force: true });
  const entries = fs.readdirSync(dir);
  if (process.platform == 'win32') {
    // The bsdtar shipped with Windows writes zip archives.
    execFileSync('C:/Windows/System32/tar.exe', ['--format', 'zip', '-cf', out, '-C', dir, ...entries]);
  } else {
    execFileSync('zip', ['-qr', out, ...entries], { cwd: dir });
  }
  console.log(out);
}

fs.mkdirSync(dist, { recursive: true });
pack(addon, `sieve-buddy-${version}.xpi`);
const atn = path.join(dist, 'atn');
fs.rmSync(atn, { recursive: true, force: true });
fs.cpSync(addon, atn, { recursive: true });
const store = { ...manifest, browser_specific_settings: { ...manifest.browser_specific_settings, gecko: { id, ...gecko } } };
fs.writeFileSync(path.join(atn, 'manifest.json'), JSON.stringify(store, null, 2) + '\n');
pack(atn, `sieve-buddy-${version}-atn.xpi`);

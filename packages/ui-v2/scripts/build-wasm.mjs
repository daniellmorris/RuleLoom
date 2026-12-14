import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';

const backend = fileURLToPath(new URL('../../../rust-backend/', import.meta.url));
const output = fileURLToPath(new URL('../generated/wasm/', import.meta.url));
const target = join(backend, 'target');
const version = '0.2.130';
const executable = (name) => {
  const filename = process.platform === 'win32' ? `${name}.exe` : name;
  const installed = join(process.env.CARGO_HOME ?? join(homedir(), '.cargo'), 'bin', filename);
  return existsSync(installed) ? installed : filename;
};
const run = (program, args, hint) => {
  const result = spawnSync(program, args, { stdio: 'inherit' });
  if (result.status !== 0) throw new Error(hint, { cause: result.error });
};

if (process.env.RULELOOM_PREBUILT_WASM === '1') {
  for (const name of ['ruleloom.js', 'ruleloom.d.ts', 'ruleloom_bg.wasm']) {
    if (!existsSync(join(output, name))) throw new Error(`Missing prebuilt simulator asset: ${name}`);
  }
  process.exit(0);
}

const bindgen = executable('wasm-bindgen');
const installedVersion = spawnSync(bindgen, ['--version'], { encoding: 'utf8' });
if (installedVersion.stdout?.trim() !== `wasm-bindgen ${version}`) {
  throw new Error(`Install wasm-bindgen-cli ${version} before building the editor.`);
}
run(executable('cargo'), [
  'build', '--manifest-path', join(backend, 'Cargo.toml'), '--target-dir', target,
  '--locked', '--lib', '--target', 'wasm32-unknown-unknown', '--release',
], 'Could not build the Rust simulator. Install the wasm32-unknown-unknown Rust target.');
mkdirSync(output, { recursive: true });
run(bindgen, [
  '--target', 'web', '--out-dir', output, '--out-name', 'ruleloom',
  join(target, 'wasm32-unknown-unknown', 'release', 'rule_loom_backend.wasm'),
], 'Could not generate the RuleLoom WASM bindings.');

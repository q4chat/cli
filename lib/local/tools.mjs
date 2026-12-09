import { mkdtemp, rename, rm, stat, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { release } from './catalog.mjs';
import { getAsset, info, onDeviceEnv, privateDir, root, run, verified, withLock } from './system.mjs';

const home = join(root, 'tools');

export async function installTool(name) {
  const asset = release.tools[name];
  const directory = join(home, asset.id);
  const executable = join(directory, asset.entry);
  const ready = async () => asset.binary
    ? verified(executable, asset.binary)
    : Boolean((await info(executable))?.isFile() && await info(join(directory, '.installed')));
  if (await ready()) return executable;
  return withLock(directory + '.lock', async () => {
    if (await ready()) return executable;
    const archive = join(home, 'archives', asset.id + '.tar.gz');
    console.log('Preparing ' + asset.id + '…');
    await getAsset(asset, archive);
    const temp = await mkdtemp(directory + '.');
    try {
      const args = ['-xzf', archive, '-C', temp];
      if (asset.strip) args.push('--strip-components', String(asset.strip));
      const unpack = await run('/usr/bin/tar', args, { stdio: 'ignore', env: onDeviceEnv() });
      const installed = join(temp, asset.entry);
      if (unpack.code !== 0 || !(await stat(installed)).isFile() ||
          (asset.binary && !await verified(installed, asset.binary))) throw new Error('Could not unpack or verify ' + asset.id + '.');
      await writeFile(join(temp, '.installed'), asset.sha256, { mode: 0o600 });
      await rm(directory, { recursive: true, force: true });
      await rename(temp, directory);
      return executable;
    } finally {
      await rm(temp, { recursive: true, force: true });
    }
  });
}

export async function adapterEnvironment() {
  const adapter = release.adapter;
  const base = join(home, adapter.id);
  const python = await installTool('python');
  const files = Object.fromEntries(adapter.files.map(file => [file.path, join(base, file.path)]));
  await withLock(base + '.lock', async () => {
    for (const file of adapter.files) await getAsset(file, files[file.path]);
    const environment = join(base, 'venv');
    const interpreter = join(environment, 'bin', 'python');
    const marker = join(environment, '.dependencies-ready');
    if (await info(marker) && await info(interpreter)) return;
    await rm(environment, { recursive: true, force: true });
    console.log('Preparing isolated Python dependencies for the local API…');
    const env = onDeviceEnv();
    await privateDir(dirname(environment));
    const create = await run(python, ['-m', 'venv', environment], { stdio: 'ignore', env });
    const requirements = fileURLToPath(new URL('./requirements.lock', import.meta.url));
    if (create.code !== 0) throw new Error('Could not create the API Python environment. Retry q4chat local serve.');
    const pip = await run(interpreter, ['-m', 'pip', '--isolated', '--disable-pip-version-check', 'install',
      '--no-cache-dir', '--index-url', 'https://pypi.org/simple', '--require-hashes', '--only-binary=:all:', '-r', requirements],
    { stdio: 'ignore', env });
    if (pip.code !== 0) throw new Error('Python dependency installation failed. Check your PyPI connection and retry q4chat local serve.');
    await writeFile(marker, adapter.id, { mode: 0o600 });
  });
  return { python: join(base, 'venv', 'bin', 'python'), adapter: files['qwen4_adapter.py'], knobs: files['qwen4.json'] };
}

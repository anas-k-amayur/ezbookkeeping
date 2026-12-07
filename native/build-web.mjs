import { spawnSync } from 'node:child_process';
import { copyFile, cp, mkdtemp, rename, rm, mkdir } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const native = fileURLToPath(new URL('.', import.meta.url));
const upstream = resolve(native, '../upstream');
const output = join(native, 'web');
const target = process.argv[2];
const entry = { android: 'mobile.html', windows: 'desktop.html' }[target];

if (!entry) {
    throw new Error('Select the android or windows web target.');
}

const result = spawnSync(process.execPath, [process.env.npm_execpath, 'run', 'build'], {
    cwd: upstream,
    stdio: 'inherit',
    env: { ...process.env, VITE_NATIVE_LEDGER: 'true' },
});
if (result.error) {
    throw result.error;
}
if (result.status !== 0) {
    process.exit(result.status ?? 1);
}

await mkdir(output, { recursive: true });
const staged = await mkdtemp(join(output, `${target}-`));
try {
    const dist = join(upstream, 'dist');
    await cp(dist, staged, { recursive: true });
    await copyFile(join(dist, entry), join(staged, 'index.html'));
    await rm(join(staged, 'mobile.html'));
    await rm(join(staged, 'desktop.html'));
    await copyFile(join(upstream, 'LICENSE'), join(staged, 'LICENSE.txt'));
    await copyFile(join(upstream, 'third-party-dependencies.json'), join(staged, 'third-party-dependencies.json'));
    const destination = join(output, target);
    await rm(destination, { recursive: true, force: true });
    await rename(staged, destination);
} finally {
    await rm(staged, { recursive: true, force: true });
}

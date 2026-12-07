import { spawnSync } from 'node:child_process';
import { mkdir, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const native = fileURLToPath(new URL('.', import.meta.url));
const upstream = join(native, '..', 'upstream');
const target = process.argv[2];
const windows = process.platform === 'win32';
const environment = {
    ...process.env,
    CGO_ENABLED: '1',
    CGO_CFLAGS: [process.env.CGO_CFLAGS, '-DSQLITE_TEMP_STORE=3'].filter(Boolean).join(' '),
};

async function build(output, flags, overrides) {
    await mkdir(dirname(output), { recursive: true });
    const result = spawnSync('go', ['build', '-trimpath', '-ldflags', '-s -w', ...flags,
        '-o', output, './cmd/ledger-engine'], {
        cwd: upstream,
        stdio: 'inherit',
        env: { ...environment, ...overrides },
    });
    if (result.error) {
        throw result.error;
    }
    if (result.status !== 0) {
        process.exit(result.status ?? 1);
    }
}

if (target === 'windows') {
    await build(join(native, 'src-tauri', 'ledger-engine.exe'), [], { GOOS: 'windows', GOARCH: 'amd64' });
} else if (target === 'android') {
    const sdk = process.env.ANDROID_HOME ?? process.env.ANDROID_SDK_ROOT;
    const ndk = process.env.ANDROID_NDK_HOME ?? (sdk && join(sdk, 'ndk', '28.2.13676358'));
    if (!ndk) {
        throw new Error('Set ANDROID_HOME or ANDROID_NDK_HOME and install NDK 28.2.13676358.');
    }
    const host = { win32: 'windows-x86_64', linux: 'linux-x86_64', darwin: 'darwin-x86_64' }[process.platform];
    if (!host) {
        throw new Error('Android cross-compilation requires a supported Android NDK host.');
    }
    const clang = join(ndk, 'toolchains', 'llvm', 'prebuilt', host, 'bin', windows ? 'clang.exe' : 'clang');
    for (const [abi, arch, triple] of [
        ['arm64-v8a', 'arm64', 'aarch64-linux-android24'],
        ['x86_64', 'amd64', 'x86_64-linux-android24'],
    ]) {
        const output = join(native, 'android', 'app', 'src', 'main', 'jniLibs', abi, 'libledger_engine.so');
        await build(output, ['-buildmode=c-shared'], {
            GOOS: 'android',
            GOARCH: arch,
            CC: `"${clang}" --target=${triple}`,
        });
        await rm(output.replace(/\.so$/, '.h'), { force: true });
    }
} else {
    throw new Error('Select the android or windows engine target.');
}

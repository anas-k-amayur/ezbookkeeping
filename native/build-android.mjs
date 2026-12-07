import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const windows = process.platform === 'win32';
const signingOptions = [
    process.env.ANDROID_SIGNING_STORE_FILE,
    process.env.ANDROID_SIGNING_STORE_PASSWORD,
    process.env.ANDROID_SIGNING_KEY_ALIAS,
    process.env.ANDROID_SIGNING_KEY_PASSWORD,
];
const needsSigning = signingOptions.some(Boolean);
if (needsSigning && !signingOptions.every(Boolean)) {
    throw new Error('Set all four ANDROID_SIGNING_* variables to build the signed release APK.');
}
const task = needsSigning ? 'assembleRelease' : 'assembleDebug';
const result = spawnSync(windows ? 'cmd.exe' : 'bash',
    windows ? ['/d', '/c', 'gradlew.bat', task] : ['./gradlew', task], {
        cwd: fileURLToPath(new URL('./android/', import.meta.url)),
        stdio: 'inherit',
    });
if (result.error) {
    throw result.error;
}
process.exitCode = result.status ?? 1;

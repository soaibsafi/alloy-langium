/**
 * Locates the Java runtime and the Alloy jar the bridge runs with, and
 * downloads the official Alloy release on request.
 */
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as https from 'node:https';
import * as path from 'node:path';

export const MIN_JAVA_VERSION = 17;

/** The Alloy release offered for download, pinned by hash. */
export const ALLOY_RELEASE = {
    version: '6.2.0',
    url: 'https://github.com/AlloyTools/org.alloytools.alloy/releases/download/v6.2.0/org.alloytools.alloy.dist.jar',
    sha256: '6b8c1cb5bc93bedfc7c61435c4e1ab6e688a242dc702a394628d9a9801edb78d',
    fileName: 'org.alloytools.alloy.dist-6.2.0.jar'
} as const;

/** Candidate java executables, most specific first. */
export function javaCandidates(setting: string | undefined, env: NodeJS.ProcessEnv, platform = process.platform): string[] {
    const exe = platform === 'win32' ? 'java.exe' : 'java';
    const list: string[] = [];
    const configured = setting?.trim();
    if (configured) {
        // Accept a JDK/JRE folder as well as the executable itself.
        const looksLikeDir = !/java(\.exe)?$/i.test(configured);
        list.push(looksLikeDir ? path.join(configured, 'bin', exe) : configured);
    }
    if (env.JAVA_HOME) list.push(path.join(env.JAVA_HOME, 'bin', exe));
    list.push(exe);
    return [...new Set(list)];
}

/** Parses the major version from `java -version` output ("1.8.0_292" → 8, "17.0.2" → 17). */
export function parseJavaVersion(output: string): number | undefined {
    const m = /version "(\d+)(?:\.(\d+))?[^"]*"/.exec(output) ?? /^(?:openjdk|java) (\d+)(?:\.(\d+))?/m.exec(output);
    if (!m) return undefined;
    const major = Number(m[1]);
    return major === 1 && m[2] ? Number(m[2]) : major;
}

export interface JavaInfo {
    executable: string
    version: number
}

/** Runs `java -version` and returns the major version, or undefined if it cannot be run. */
export function probeJava(executable: string): Promise<number | undefined> {
    return new Promise(resolve => {
        let output = '';
        let child;
        try {
            child = spawn(executable, ['-version'], { windowsHide: true });
        } catch {
            resolve(undefined);
            return;
        }
        child.stdout.on('data', d => output += d);
        child.stderr.on('data', d => output += d);
        child.on('error', () => resolve(undefined));
        child.on('close', () => resolve(parseJavaVersion(output)));
    });
}

/** Finds the first candidate that runs; reports its version even when it is too old. */
export async function findJava(setting: string | undefined, env = process.env): Promise<JavaInfo | undefined> {
    for (const candidate of javaCandidates(setting, env)) {
        const version = await probeJava(candidate);
        if (version !== undefined) return { executable: candidate, version };
    }
    return undefined;
}

/** The Alloy jar to use: the configured one, else a previously downloaded release. */
export function resolveAlloyJar(setting: string | undefined, storageDir: string): { path: string, source: 'setting' | 'downloaded' } | undefined {
    const configured = setting?.trim();
    if (configured) return { path: configured, source: 'setting' };
    const downloaded = path.join(storageDir, ALLOY_RELEASE.fileName);
    return fs.existsSync(downloaded) ? { path: downloaded, source: 'downloaded' } : undefined;
}

export function sha256File(file: string): Promise<string> {
    return new Promise((resolve, reject) => {
        const hash = createHash('sha256');
        fs.createReadStream(file).on('data', d => hash.update(d)).on('end', () => resolve(hash.digest('hex'))).on('error', reject);
    });
}

/**
 * Downloads the pinned Alloy release into storageDir and verifies its hash.
 * Reports progress as a fraction in [0, 1] when the size is known.
 */
export async function downloadAlloy(storageDir: string, onProgress?: (fraction: number) => void, isCancelled?: () => boolean): Promise<string> {
    fs.mkdirSync(storageDir, { recursive: true });
    const target = path.join(storageDir, ALLOY_RELEASE.fileName);
    const tmp = `${target}.part`;
    await fetchTo(ALLOY_RELEASE.url, tmp, onProgress, isCancelled);
    const actual = await sha256File(tmp);
    if (actual !== ALLOY_RELEASE.sha256) {
        fs.rmSync(tmp, { force: true });
        throw new Error(`The downloaded Alloy jar does not match the expected checksum (got ${actual}).`);
    }
    fs.renameSync(tmp, target);
    return target;
}

function fetchTo(url: string, file: string, onProgress?: (fraction: number) => void, isCancelled?: () => boolean, redirects = 5): Promise<void> {
    return new Promise((resolve, reject) => {
        const req = https.get(url, { headers: { 'User-Agent': 'vscode-alloy' } }, res => {
            if (res.statusCode && res.statusCode >= 300 && res.statusCode < 400 && res.headers.location && redirects > 0) {
                res.resume();
                resolve(fetchTo(new URL(res.headers.location, url).toString(), file, onProgress, isCancelled, redirects - 1));
                return;
            }
            if (res.statusCode !== 200) {
                res.resume();
                reject(new Error(`Download failed: HTTP ${res.statusCode}`));
                return;
            }
            const total = Number(res.headers['content-length'] ?? 0);
            let received = 0;
            const out = fs.createWriteStream(file);
            res.on('data', (chunk: Buffer) => {
                received += chunk.length;
                if (isCancelled?.()) {
                    req.destroy(new Error('Download cancelled.'));
                    return;
                }
                if (total > 0) onProgress?.(received / total);
            });
            res.pipe(out);
            out.on('finish', () => out.close(() => resolve()));
            out.on('error', reject);
            res.on('error', err => {
                out.destroy();
                fs.rmSync(file, { force: true });
                reject(err);
            });
        });
        req.on('error', err => {
            fs.rmSync(file, { force: true });
            reject(err);
        });
    });
}

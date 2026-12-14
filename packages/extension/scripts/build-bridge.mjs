//@ts-check
/**
 * Compiles the Java bridge (bridge/src) into out/bridge/alloy-bridge.jar.
 *
 * The bridge is compiled against the Alloy API but does not contain it: at
 * runtime it is put on the classpath next to the user's own Alloy jar.
 *
 * The Alloy jar used for compiling is, in order: $ALLOY_JAR, packages/lib/org.alloytools.alloy.dist.jar,
 * or (with --download, as in CI) the Alloy release downloaded into .cache/.
 * Without a JDK or an Alloy jar, the step is skipped with a warning, so the
 * TypeScript parts can still be built.
 */
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { downloadFile } from './download.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const srcDir = path.join(root, 'bridge', 'src');
const classesDir = path.join(root, 'bridge', 'build', 'classes');
const outJar = path.join(root, 'out', 'bridge', 'alloy-bridge.jar');
const ALLOY_VERSION = '6.2.0';
const ALLOY_URL = `https://github.com/AlloyTools/org.alloytools.alloy/releases/download/v${ALLOY_VERSION}/org.alloytools.alloy.dist.jar`;
const download = process.argv.includes('--download');
const strict = process.argv.includes('--strict') || !!process.env.CI;

function listJava(dir) {
    return fs.readdirSync(dir, { withFileTypes: true }).flatMap(e => {
        const p = path.join(dir, e.name);
        return e.isDirectory() ? listJava(p) : e.name.endsWith('.java') ? [p] : [];
    });
}

function tool(name) {
    const exe = process.platform === 'win32' ? `${name}.exe` : name;
    if (process.env.JAVA_HOME) {
        const p = path.join(process.env.JAVA_HOME, 'bin', exe);
        if (fs.existsSync(p)) return p;
    }
    return exe;
}

function skip(message) {
    if (strict) {
        console.error(`[bridge] ${message}`);
        process.exit(1);
    }
    console.warn(`[bridge] Skipped: ${message}`);
    process.exit(0);
}

async function alloyJar() {
    const candidates = [process.env.ALLOY_JAR, path.resolve(root, '..', 'lib', 'org.alloytools.alloy.dist.jar'), path.join(root, '.cache', `org.alloytools.alloy.dist-${ALLOY_VERSION}.jar`)];
    for (const c of candidates) {
        if (c && fs.existsSync(c)) return c;
    }
    if (!download) return undefined;
    const target = candidates[2];
    console.log(`[bridge] Downloading Alloy ${ALLOY_VERSION} to compile against...`);
    await downloadFile(ALLOY_URL, /** @type {string} */ (target));
    return target;
}

const sources = listJava(srcDir);
const newestSource = Math.max(...sources.map(f => fs.statSync(f).mtimeMs), fs.statSync(fileURLToPath(import.meta.url)).mtimeMs);
if (fs.existsSync(outJar) && fs.statSync(outJar).mtimeMs >= newestSource) {
    console.log('[bridge] alloy-bridge.jar is up to date.');
    process.exit(0);
}

const jar = await alloyJar();
if (!jar) {
    skip('no Alloy jar to compile against. Put it in packages/lib/, set ALLOY_JAR, or run with --download.');
}

const javac = tool('javac');
const version = spawnSync(javac, ['-version'], { encoding: 'utf8' });
if (version.error || version.status !== 0) {
    skip('javac (JDK 17 or newer) was not found. Set JAVA_HOME or add it to PATH.');
}

fs.rmSync(classesDir, { recursive: true, force: true });
fs.mkdirSync(classesDir, { recursive: true });
const compile = spawnSync(javac, ['--release', '17', '-encoding', 'UTF-8', '-nowarn', '-cp', /** @type {string} */ (jar), '-d', classesDir, ...sources], { stdio: 'inherit' });
if (compile.status !== 0) {
    console.error('[bridge] javac failed.');
    process.exit(1);
}

fs.mkdirSync(path.dirname(outJar), { recursive: true });
fs.rmSync(outJar, { force: true });
const pack = spawnSync(tool('jar'), ['--create', '--file', outJar, '-C', classesDir, '.'], { stdio: 'inherit' });
if (pack.status !== 0) {
    console.error('[bridge] jar failed.');
    process.exit(1);
}
console.log(`[bridge] Built ${path.relative(root, outJar)}`);

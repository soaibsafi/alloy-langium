//@ts-check
import * as esbuild from 'esbuild';
import * as fs from 'node:fs';
import * as path from 'node:path';

const watch = process.argv.includes('--watch');
const minify = process.argv.includes('--minify');

const success = watch ? 'Watch build succeeded' : 'Build succeeded';

function getTime() {
    const date = new Date();
    return `[${`${padZeroes(date.getHours())}:${padZeroes(date.getMinutes())}:${padZeroes(date.getSeconds())}`}] `;
}

function padZeroes(i) {
    return i.toString().padStart(2, '0');
}

/** Bundled packages per build, merged into ThirdPartyNotices.txt (MIT and similar licenses require it). */
const bundledInputs = new Map();

function writeThirdPartyNotices() {
    const dirs = new Set();
    for (const inputs of bundledInputs.values()) {
        for (const input of inputs) {
            const match = input.match(/^(.*node_modules\/(?:@[^/]+\/)?[^/]+)\//);
            if (match) dirs.add(match[1]);
        }
    }
    const sections = [...dirs].sort((a, b) => path.basename(a).localeCompare(path.basename(b))).map(dir => {
        const pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
        const licenseFile = fs.readdirSync(dir).find(file => /^(licen[sc]e|copying)/i.test(file));
        const text = licenseFile ? fs.readFileSync(path.join(dir, licenseFile), 'utf8').trim() : `License: ${pkg.license}`;
        return `${pkg.name}@${pkg.version} (${pkg.license})\n${'-'.repeat(60)}\n${text}`;
    });
    const vizLicense = fs.readFileSync('src/webview/viz/LICENSE.txt', 'utf8').trim();
    fs.writeFileSync('ThirdPartyNotices.txt',
        `This extension bundles the following third-party code.\n\n` +
        `Alloy visualizer port (src/webview/viz)\n${'-'.repeat(60)}\n${vizLicense}\n\n\n${sections.join('\n\n\n')}\n`);
}

function plugin(name) {
    return {
        name: `${name}-watch-plugin`,
        setup(build) {
            build.onEnd(result => {
                if (result.errors.length === 0) {
                    if (result.metafile) bundledInputs.set(name, Object.keys(result.metafile.inputs));
                    if (bundledInputs.size === 2) writeThirdPartyNotices();
                    console.log(getTime() + `${success} (${name})`);
                }
            });
        },
    };
}

const node = await esbuild.context({
    // Entry points for the vscode extension and the language server
    entryPoints: ['src/extension/main.ts', 'src/language/main.ts'],
    outdir: 'out',
    bundle: true,
    target: "ES2017",
    // VSCode's extension host is still using cjs, so we need to transform the code
    format: 'cjs',
    // To prevent confusing node, we explicitly use the `.cjs` extension
    outExtension: {
        '.js': '.cjs'
    },
    loader: { '.ts': 'ts' },
    external: ['vscode'],
    platform: 'node',
    sourcemap: !minify,
    metafile: true,
    minify,
    plugins: [plugin('extension')]
});

// The visualizer webview: React app plus its CSS, as out/webview/viz.js and viz.css.
const webview = await esbuild.context({
    entryPoints: { viz: 'src/webview/main.tsx' },
    outdir: 'out/webview',
    bundle: true,
    target: 'ES2020',
    format: 'iife',
    platform: 'browser',
    jsx: 'automatic',
    loader: { '.ts': 'ts', '.tsx': 'tsx' },
    define: { 'process.env.NODE_ENV': JSON.stringify(minify || !watch ? 'production' : 'development') },
    sourcemap: !minify,
    metafile: true,
    minify,
    plugins: [plugin('webview')]
});

if (watch) {
    await Promise.all([node.watch(), webview.watch()]);
} else {
    await Promise.all([node.rebuild(), webview.rebuild()]);
    await Promise.all([node.dispose(), webview.dispose()]);
}

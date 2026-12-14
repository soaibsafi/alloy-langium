//@ts-check
import * as fs from 'node:fs';
import * as https from 'node:https';
import * as path from 'node:path';

/** Downloads a URL (following redirects) to a file, via a temporary file. */
export function downloadFile(url, target, redirects = 5) {
    return new Promise((resolve, reject) => {
        https.get(url, { headers: { 'User-Agent': 'alloy-vscode-build' } }, res => {
            if (res.statusCode && res.statusCode >= 300 && res.statusCode < 400 && res.headers.location && redirects > 0) {
                res.resume();
                resolve(downloadFile(new URL(res.headers.location, url).toString(), target, redirects - 1));
                return;
            }
            if (res.statusCode !== 200) {
                res.resume();
                reject(new Error(`GET ${url} failed with HTTP ${res.statusCode}`));
                return;
            }
            fs.mkdirSync(path.dirname(target), { recursive: true });
            const tmp = `${target}.part`;
            const file = fs.createWriteStream(tmp);
            res.pipe(file);
            file.on('finish', () => file.close(() => {
                fs.renameSync(tmp, target);
                resolve(target);
            }));
            file.on('error', reject);
        }).on('error', reject);
    });
}

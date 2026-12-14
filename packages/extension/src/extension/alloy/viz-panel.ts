/**
 * The Alloy Analyzer panel: one webview with the Analyzer's message pane
 * ("Results") and the visualizer. As in the Alloy Analyzer, instances are
 * shown on demand from the results' Instance/Counterexample links (or right
 * away with alloy.analyzer.autoVisualize).
 */
import { randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as vscode from 'vscode';
import type { EnumerateMode } from './bridge.js';
import { outcome, type Analyzer, type AnalyzerListener, type ResultEntry } from './analyzer.js';
import type { FromWebview, RunRecord, ToWebview } from '../../webview/protocol.js';

const THEMES_KEY = 'alloy.viz.themes';
const MAX_THEMES = 100;

export class AnalyzerPanel implements AnalyzerListener, vscode.Disposable {
    private panel: vscode.WebviewPanel | undefined;
    private entry: ResultEntry | undefined;
    private ready = false;
    private queue: ToWebview[] = [];
    private runsTimer: ReturnType<typeof setTimeout> | undefined;

    constructor(private readonly context: vscode.ExtensionContext, private readonly analyzer: Analyzer) {}

    dispose(): void {
        if (this.runsTimer) clearTimeout(this.runsTimer);
        this.panel?.dispose();
    }

    // ------------------------------------------------------------------ analyzer events

    onRuns(runs: readonly RunRecord[], reveal: boolean): void {
        if (reveal) {
            const panel = this.ensurePanel(false);
            panel.reveal(panel.viewColumn ?? vscode.ViewColumn.Beside, true);
            this.post({ type: 'showResults' });
        }
        if (!this.panel) return;
        // Progress lines can come in bursts: send at most every 100ms.
        if (this.runsTimer) return;
        this.runsTimer = setTimeout(() => {
            this.runsTimer = undefined;
            this.post({ type: 'runs', runs: [...this.analyzer.runRecords] });
        }, reveal ? 0 : 100);
    }

    onAutoVisualize(entry: ResultEntry): void {
        this.show(entry, true);
    }

    onBusy(busy: boolean, label?: string): void {
        this.post({ type: 'busy', busy, label });
    }

    // ------------------------------------------------------------------ commands

    /** Shows the results (the Analyzer's message pane). */
    /** A visualizer keyboard shortcut; the webview checks it the way it enables its buttons. */
    shortcut(mode: EnumerateMode): void {
        this.post({ type: 'shortcut', mode });
    }

    showResults(): void {
        const panel = this.ensurePanel(true);
        panel.reveal(panel.viewColumn ?? vscode.ViewColumn.Beside, false);
        this.post({ type: 'runs', runs: [...this.analyzer.runRecords] });
        this.post({ type: 'showResults' });
    }

    /** Shows the latest instance or counterexample, or tells the user there is none. */
    showLatest(): void {
        const latest = [...this.analyzer.results].reverse().find(e => e.result.satisfiable);
        if (!latest) {
            void vscode.window.showInformationMessage('There is no Alloy instance to show yet. Execute a run or check command first.');
            return;
        }
        this.show(latest, true);
    }

    private show(entry: ResultEntry, reveal: boolean): void {
        this.entry = entry;
        const panel = this.ensurePanel(reveal);
        if (reveal) panel.reveal(panel.viewColumn ?? vscode.ViewColumn.Beside, true);
        this.post(this.solutionMessage(entry));
    }

    private solutionMessage(entry: ResultEntry): ToWebview {
        const r = entry.result;
        return {
            type: 'solution',
            solution: {
                entryId: entry.id,
                xml: r.xml ?? '',
                texts: r.texts ?? [],
                tables: r.tables ?? [],
                commandText: r.command.text,
                commandLabel: r.command.label,
                isCheck: r.command.check,
                outcome: outcome(r).long,
                instanceNumber: entry.instanceNumber,
                incremental: r.incremental,
                current: this.analyzer.isCurrent(entry),
                fileName: path.basename(entry.file),
                hasConfigs: r.hasConfigs !== false,
                enumeratedBy: entry.enumeratedBy,
                isMetamodel: entry.isMetamodel
            }
        };
    }

    // ------------------------------------------------------------------ webview

    private ensurePanel(reveal: boolean): vscode.WebviewPanel {
        if (this.panel) return this.panel;
        const root = vscode.Uri.joinPath(this.context.extensionUri, 'out', 'webview');
        const panel = vscode.window.createWebviewPanel('alloyAnalyzer', 'Alloy Analyzer', {
            viewColumn: vscode.ViewColumn.Beside,
            preserveFocus: !reveal
        }, {
            enableScripts: true,
            retainContextWhenHidden: true,
            localResourceRoots: [root]
        });
        panel.iconPath = vscode.Uri.joinPath(this.context.extensionUri, 'images', 'viz.svg');
        panel.webview.html = this.html(panel.webview, root);
        panel.webview.onDidReceiveMessage((m: FromWebview) => void this.receive(m));
        panel.onDidDispose(() => {
            this.panel = undefined;
            this.ready = false;
            this.queue = [];
        });
        this.panel = panel;
        // The webview asks for the state once it has loaded (see 'ready').
        return panel;
    }

    private post(message: ToWebview): void {
        if (!this.panel) return;
        if (!this.ready) {
            // Keep only the newest of each kind while the webview loads.
            if (message.type === 'solution' || message.type === 'runs' || message.type === 'showResults') {
                this.queue = this.queue.filter(m => m.type !== message.type);
            }
            this.queue.push(message);
            return;
        }
        void this.panel.webview.postMessage(message);
    }

    private async receive(m: FromWebview): Promise<void> {
        switch (m.type) {
            case 'ready': {
                this.ready = true;
                const themes = this.context.globalState.get<Record<string, unknown>>(THEMES_KEY, {});
                const initial: ToWebview[] = [{ type: 'themes', themes }, { type: 'runs', runs: [...this.analyzer.runRecords] }];
                for (const q of [...initial, ...this.queue.filter(q => q.type !== 'runs')]) void this.panel?.webview.postMessage(q);
                this.queue = [];
                break;
            }
            case 'showInstance': {
                const entry = this.analyzer.entry(m.entryId);
                if (entry?.result.satisfiable) this.show(entry, false);
                else void vscode.window.showWarningMessage('This result is no longer available. Execute the command again.');
                break;
            }
            case 'showCore':
                await this.analyzer.revealCore(m.entryId);
                break;
            case 'goto':
                await this.analyzer.revealPos(m.pos);
                break;
            case 'openFile':
                await this.analyzer.openOutput(m.path);
                break;
            case 'stop':
                if (this.analyzer.isRunning) this.analyzer.stop();
                break;
            case 'clearResults':
                this.analyzer.clearRuns();
                break;
            case 'openSetting':
                await vscode.commands.executeCommand('workbench.action.openSettings', m.id);
                break;
            case 'enumerate':
                await this.enumerate(m.mode, m.state);
                break;
            case 'eval': {
                const entry = this.entry;
                const reply = entry ? await this.analyzer.evaluate(entry, m.expr, m.state) : { error: 'No instance.' };
                this.post({ type: 'evalResult', requestId: m.requestId, ...reply });
                break;
            }
            case 'confirm': {
                const ok = await vscode.window.showWarningMessage(m.message, { modal: true }, 'OK');
                this.post({ type: 'confirmResult', requestId: m.requestId, ok: ok === 'OK' });
                break;
            }
            case 'alert':
                void vscode.window.showErrorMessage(m.message);
                break;
            case 'saveFile': {
                const saved = await this.saveFile(m.fileName, m.data, m.encoding, m.path);
                if (m.requestId !== undefined) this.post({ type: 'fileSaved', requestId: m.requestId, path: saved });
                break;
            }
            case 'pick': {
                const items = m.options.map(label => ({ label, picked: label === m.defaultValue }));
                const active = items.find(i => i.picked);
                const qp = vscode.window.createQuickPick();
                qp.title = m.title;
                qp.items = items;
                if (active) qp.activeItems = [active];
                const value = await new Promise<string | undefined>(resolve => {
                    qp.onDidAccept(() => resolve(qp.selectedItems[0]?.label));
                    qp.onDidHide(() => resolve(undefined));
                    qp.show();
                });
                qp.dispose();
                this.post({ type: 'pickResult', requestId: m.requestId, value });
                break;
            }
            case 'ask': {
                const choice = await vscode.window.showWarningMessage(m.message, { modal: true }, ...m.buttons);
                this.post({ type: 'askResult', requestId: m.requestId, choice });
                break;
            }
            case 'openTextFile': {
                const base = this.entry ? vscode.Uri.file(path.dirname(this.entry.file)) : undefined;
                const picked = await vscode.window.showOpenDialog({
                    title: m.title, canSelectMany: false, defaultUri: base, filters: { [m.title]: m.extensions }
                });
                const file = picked?.[0]?.fsPath;
                let text: string | undefined;
                if (file) {
                    try {
                        text = await fs.promises.readFile(file, 'utf8');
                    } catch (error) {
                        void vscode.window.showErrorMessage(`Cannot read ${file}: ${error instanceof Error ? error.message : String(error)}`);
                    }
                }
                this.post({ type: 'fileOpened', requestId: m.requestId, path: text === undefined ? undefined : file, text });
                break;
            }
            case 'saveTheme': {
                const themes = { ...this.context.globalState.get<Record<string, unknown>>(THEMES_KEY, {}) };
                delete themes[m.signature];
                themes[m.signature] = m.theme;
                const keys = Object.keys(themes);
                for (const old of keys.slice(0, Math.max(0, keys.length - MAX_THEMES))) delete themes[old];
                await this.context.globalState.update(THEMES_KEY, themes);
                break;
            }
            case 'showSource':
                if (this.entry) await vscode.window.showTextDocument(vscode.Uri.file(this.entry.file), { preview: false, viewColumn: vscode.ViewColumn.One });
                break;
        }
    }

    private async enumerate(mode: EnumerateMode, state: number): Promise<void> {
        const entry = this.entry;
        if (!entry) return;
        const next = await this.analyzer.enumerate(entry, mode, state);
        if (next === 'exhausted') {
            this.post({ type: 'exhausted', mode });
        } else if (next) {
            this.show(next, false);
        }
    }

    /** Writes to `knownPath`, or where the user chooses; returns the path written. */
    private async saveFile(fileName: string, data: string, encoding: 'utf8' | 'base64', knownPath?: string): Promise<string | undefined> {
        let target = knownPath;
        if (!target) {
            const base = knownPath ? path.dirname(knownPath) : this.entry ? path.dirname(this.entry.file) : undefined;
            const ext = path.extname(fileName).slice(1);
            const picked = await vscode.window.showSaveDialog({
                defaultUri: base ? vscode.Uri.file(path.join(base, fileName)) : undefined,
                filters: ext ? { [ext.toUpperCase()]: [ext] } : undefined
            });
            target = picked?.fsPath;
        }
        if (!target) return undefined;
        try {
            await fs.promises.writeFile(target, Buffer.from(data, encoding));
        } catch (error) {
            void vscode.window.showErrorMessage(`Cannot write ${target}: ${error instanceof Error ? error.message : String(error)}`);
            return undefined;
        }
        void vscode.window.showInformationMessage(`Saved ${path.basename(target)}.`);
        return target;
    }

    private html(webview: vscode.Webview, root: vscode.Uri): string {
        const nonce = randomBytes(16).toString('base64');
        const script = webview.asWebviewUri(vscode.Uri.joinPath(root, 'viz.js'));
        const style = webview.asWebviewUri(vscode.Uri.joinPath(root, 'viz.css'));
        const csp = [
            "default-src 'none'",
            `img-src ${webview.cspSource} data: blob:`,
            `style-src ${webview.cspSource} 'unsafe-inline'`,
            `font-src ${webview.cspSource}`,
            `script-src 'nonce-${nonce}'`
        ].join('; ');
        return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="${csp}">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<link rel="stylesheet" href="${style}">
<title>Alloy Analyzer</title>
</head>
<body>
<div id="root"></div>
<script nonce="${nonce}" src="${script}"></script>
</body>
</html>`;
    }
}

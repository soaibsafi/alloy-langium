import type { LanguageClientOptions, ServerOptions } from 'vscode-languageclient/node.js';
import * as vscode from 'vscode';
import * as path from 'node:path';
import { LanguageClient, TransportKind } from 'vscode-languageclient/node.js';
import { Analyzer, CONFIG } from './alloy/analyzer.js';
import { AnalyzerPanel } from './alloy/viz-panel.js';

let client: LanguageClient | undefined;
let outputChannel: vscode.OutputChannel;
let statusBarItem: vscode.StatusBarItem;
let analyzer: Analyzer | undefined;

const EXTENSION_ID = 'Soaibuzzaman.vscode-alloy-langium';

export async function activate(context: vscode.ExtensionContext): Promise<void> {
    outputChannel = vscode.window.createOutputChannel('Alloy Language Server');
    outputChannel.appendLine('[Alloy] Activating VS Code Extension...');
    const analyzerLog = vscode.window.createOutputChannel('Alloy Analyzer');
    context.subscriptions.push(outputChannel, analyzerLog);

    statusBarItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100);
    statusBarItem.command = 'alloy.showModelStats';
    context.subscriptions.push(statusBarItem);

    // Update status bar on active editor change or document save/edit
    context.subscriptions.push(
        vscode.window.onDidChangeActiveTextEditor(() => updateStatusBar(vscode.window.activeTextEditor)),
        vscode.workspace.onDidChangeTextDocument(e => {
            if (vscode.window.activeTextEditor && e.document === vscode.window.activeTextEditor.document) {
                updateStatusBar(vscode.window.activeTextEditor);
            }
        })
    );

    updateStatusBar(vscode.window.activeTextEditor);

    analyzer = new Analyzer(context, analyzerLog);
    const viz = new AnalyzerPanel(context, analyzer);
    analyzer.setListener(viz);
    context.subscriptions.push(analyzer, viz);
    const codeLenses = new AlloyCodeLensProvider(analyzer);

    const activeAlloyDocument = (): vscode.TextDocument | undefined => {
        const doc = vscode.window.activeTextEditor?.document;
        if (doc?.languageId === 'alloy') return doc;
        void vscode.window.showWarningMessage('Open an Alloy model (.als) first.');
        return undefined;
    };

    // Register commands
    context.subscriptions.push(
        vscode.commands.registerCommand('alloy.showModelStats', () => showModelStatsCommand()),
        vscode.commands.registerCommand('alloy.restartServer', () => restartServerCommand(context)),
        vscode.commands.registerCommand('alloy.executeCommand', async (uri?: string | vscode.Uri, line?: number) => {
            if (uri !== undefined && line !== undefined) {
                const doc = await vscode.workspace.openTextDocument(typeof uri === 'string' ? vscode.Uri.parse(uri) : uri);
                await analyzer!.execute(doc, line);
                return;
            }
            const editor = vscode.window.activeTextEditor;
            const doc = activeAlloyDocument();
            if (!doc || !editor) return;
            // The command at or above the cursor, like "Execute" in the Analyzer's editor.
            const commands = analyzer!.commandsOf(doc);
            const cursor = editor.selection.active.line;
            const current = [...commands].reverse().find(c => c.line <= cursor) ?? commands[0];
            if (!current) {
                void vscode.window.showInformationMessage('This model has no run or check commands.');
                return;
            }
            await analyzer!.execute(doc, current.line);
        }),
        vscode.commands.registerCommand('alloy.executeLatest', async () => {
            const doc = vscode.window.activeTextEditor?.document;
            await analyzer!.executeLatest(doc?.languageId === 'alloy' ? doc : undefined);
        }),
        vscode.commands.registerCommand('alloy.showMetamodel', async () => {
            const doc = activeAlloyDocument();
            if (doc) await analyzer!.showMetamodel(doc);
        }),
        vscode.commands.registerCommand('alloy.executeAll', async () => {
            const doc = activeAlloyDocument();
            if (doc) await analyzer!.executeAll(doc);
        }),
        vscode.commands.registerCommand('alloy.listCommands', async () => analyzer!.pickAndExecute(activeAlloyDocument())),
        vscode.commands.registerCommand('alloy.stop', () => analyzer!.stop()),
        vscode.commands.registerCommand('alloy.showVisualizer', () => viz.showLatest()),
        vscode.commands.registerCommand('alloy.viz.next', () => viz.shortcut('next')),
        vscode.commands.registerCommand('alloy.viz.newConfig', () => viz.shortcut('config')),
        vscode.commands.registerCommand('alloy.viz.newTrace', () => viz.shortcut('trace')),
        vscode.commands.registerCommand('alloy.viz.newInit', () => viz.shortcut('init')),
        vscode.commands.registerCommand('alloy.viz.newFork', () => viz.shortcut('fork')),
        vscode.commands.registerCommand('alloy.showResults', () => analyzer!.showOutput()),
        vscode.commands.registerCommand('alloy.selectSolver', () => analyzer!.selectSolver()),
        vscode.commands.registerCommand('alloy.downloadAlloy', () => analyzer!.downloadJar()),
        vscode.commands.registerCommand('alloy.selectAlloyJar', () => analyzer!.selectJar()),
        vscode.commands.registerCommand('alloy.openSettings', () => vscode.commands.executeCommand('workbench.action.openSettings', `@ext:${EXTENSION_ID}`)),
        vscode.languages.registerCodeLensProvider({ language: 'alloy' }, codeLenses),
        vscode.workspace.onDidChangeConfiguration(e => {
            if (e.affectsConfiguration(`${CONFIG}.codeLens`)) codeLenses.refresh();
        })
    );

    void vscode.commands.executeCommand('setContext', 'alloy.running', false);
    client = await startLanguageClient(context);
}

export async function deactivate(): Promise<void> {
    analyzer?.dispose();
    analyzer = undefined;
    if (client) {
        await client.stop();
        client = undefined;
    }
}

/** "Execute" above each run/check command, like the commands in the Analyzer's Execute menu. */
class AlloyCodeLensProvider implements vscode.CodeLensProvider {
    private readonly changed = new vscode.EventEmitter<void>();
    readonly onDidChangeCodeLenses = this.changed.event;

    constructor(private readonly analyzer: Analyzer) {}

    refresh(): void {
        this.changed.fire();
    }

    provideCodeLenses(document: vscode.TextDocument): vscode.CodeLens[] {
        if (!vscode.workspace.getConfiguration(CONFIG).get<boolean>('codeLens', true)) return [];
        return this.analyzer.commandsOf(document).map(c => {
            const range = new vscode.Range(c.line, c.character, c.line, c.character);
            return new vscode.CodeLens(range, {
                title: c.kind === 'run' ? '$(play) Execute' : '$(check) Check',
                tooltip: `Execute: ${c.text}`,
                command: 'alloy.executeCommand',
                arguments: [document.uri.toString(), c.line]
            });
        });
    }
}

function analyzeModelText(text: string) {
    const lines = text.split(/\r?\n/).length;
    const sigs = (text.match(/^\s*(?:abstract\s+|one\s+|lone\s+|some\s+|private\s+|var\s+)*sig\s+([A-Za-z0-9_,\s]+)/gm) || []).length;
    const preds = (text.match(/^\s*(?:private\s+|var\s+)*pred\s+([A-Za-z0-9_]+)/gm) || []).length;
    const funs = (text.match(/^\s*(?:private\s+|var\s+)*fun\s+([A-Za-z0-9_]+)/gm) || []).length;
    const facts = (text.match(/^\s*(?:private\s+|var\s+)*fact\s*([A-Za-z0-9_]*)/gm) || []).length;
    const asserts = (text.match(/^\s*(?:private\s+|var\s+)*assert\s+([A-Za-z0-9_]+)/gm) || []).length;
    const cmds = (text.match(/^\s*(?:run|check)\s+([A-Za-z0-9_]+)/gm) || []).length;

    let complexity = lines * 0.1 + text.length * 0.001 + sigs * 2 + preds * 3 + funs * 3 + facts * 4 + asserts * 3 + cmds * 1;
    const complexKeywords = ['all', 'some', 'no', 'lone', 'one', 'let', 'implies', 'iff'];
    complexKeywords.forEach(kw => {
        const matches = (text.match(new RegExp(`\\b${kw}\\b`, 'g')) || []).length;
        complexity += matches * 0.5;
    });

    return {
        lines,
        size: text.length,
        sigs,
        preds,
        funs,
        facts,
        asserts,
        cmds,
        complexity: Math.round(complexity * 100) / 100
    };
}

function updateStatusBar(editor: vscode.TextEditor | undefined): void {
    if (!editor || editor.document.languageId !== 'alloy') {
        statusBarItem.hide();
        return;
    }

    const stats = analyzeModelText(editor.document.getText());
    statusBarItem.text = `$(symbol-class) ${stats.sigs} sigs | $(symbol-method) ${stats.preds} preds`;
    statusBarItem.tooltip = `Alloy Model: ${stats.sigs} signatures, ${stats.preds} predicates, ${stats.facts} facts\nComplexity Score: ${stats.complexity}\nClick to show full report`;
    statusBarItem.show();
}

function showModelStatsCommand(): void {
    const editor = vscode.window.activeTextEditor;
    if (!editor || editor.document.languageId !== 'alloy') {
        vscode.window.showWarningMessage('Please open an Alloy specification (.als) file to view model statistics.');
        return;
    }

    const doc = editor.document;
    const stats = analyzeModelText(doc.getText());
    const fileName = path.basename(doc.fileName);

    outputChannel.show(true);
    outputChannel.appendLine('====================================================');
    outputChannel.appendLine(` 📊 ALLOY MODEL STATISTICS: ${fileName}`);
    outputChannel.appendLine('====================================================');
    outputChannel.appendLine(` 📁 File Size:         ${stats.size} bytes (${stats.lines} lines)`);
    outputChannel.appendLine(` 🔷 Signatures (sig):  ${stats.sigs}`);
    outputChannel.appendLine(` 🔶 Predicates (pred): ${stats.preds}`);
    outputChannel.appendLine(` 🔹 Functions (fun):   ${stats.funs}`);
    outputChannel.appendLine(` 📜 Facts (fact):      ${stats.facts}`);
    outputChannel.appendLine(` 🛡 Assertions (assert): ${stats.asserts}`);
    outputChannel.appendLine(` 🚀 Commands (run/check): ${stats.cmds}`);
    outputChannel.appendLine(` 🧮 Complexity Score:  ${stats.complexity}`);
    outputChannel.appendLine('====================================================\n');

    vscode.window.showInformationMessage(
        `Alloy Model '${fileName}': ${stats.sigs} sigs, ${stats.preds} preds, ${stats.facts} facts. Complexity: ${stats.complexity}`,
        'Show Report'
    ).then(selection => {
        if (selection === 'Show Report') {
            outputChannel.show(true);
        }
    });
}

async function restartServerCommand(context: vscode.ExtensionContext): Promise<void> {
    outputChannel.appendLine('[Alloy] Restarting Language Server...');
    if (client) {
        await client.stop();
        client = undefined;
    }
    client = await startLanguageClient(context);
    vscode.window.showInformationMessage('Alloy Language Server restarted.');
}

async function startLanguageClient(context: vscode.ExtensionContext): Promise<LanguageClient> {
    const serverModule = context.asAbsolutePath(path.join('out', 'language', 'main.cjs'));
    const debugOptions = { execArgv: ['--nolazy', `--inspect${process.env.DEBUG_BREAK ? '-brk' : ''}=${process.env.DEBUG_SOCKET || '6009'}`] };

    const serverOptions: ServerOptions = {
        run: { module: serverModule, transport: TransportKind.ipc },
        debug: { module: serverModule, transport: TransportKind.ipc, options: debugOptions }
    };

    const clientOptions: LanguageClientOptions = {
        documentSelector: [{ scheme: '*', language: 'alloy' }],
        outputChannel
    };

    const newClient = new LanguageClient(
        'alloy',
        'Alloy Language Server',
        serverOptions,
        clientOptions
    );

    outputChannel.appendLine('[Alloy] Starting Language Client and Server...');
    await newClient.start();
    outputChannel.appendLine('[Alloy] Language Server started successfully.');
    return newClient;
}

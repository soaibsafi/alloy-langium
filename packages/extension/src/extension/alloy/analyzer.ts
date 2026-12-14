/**
 * The Alloy Analyzer inside VS Code: executes run/check commands through the
 * Java bridge, keeps the results as the Analyzer's message pane does, reports
 * errors and unsat cores in the editor, and feeds the visualizer.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as vscode from 'vscode';
import {
    Bridge,
    BridgeError,
    BridgeExitedError,
    type BridgeInfo,
    type BridgeWarning,
    type EnumerateMode,
    type Pos,
    type SolvedResult
} from './bridge.js';
import { scanCommands, type ScannedCommand } from './commands-scanner.js';
import { describeOptions, readAnalyzerOptions, type AnalyzerOptions } from './options.js';
import { ALLOY_RELEASE, MIN_JAVA_VERSION, downloadAlloy, findJava, resolveAlloyJar } from './runtime.js';
import type { RunRecord, SourcePos } from '../../webview/protocol.js';

export const CONFIG = 'alloy';

/** A solved command (or a further solution of one), kept so it can be shown on demand. */
export interface ResultEntry {
    id: number
    file: string
    /** The bridge solution id; only the newest solution can be enumerated or evaluated. */
    solutionId: number
    result: SolvedResult
    /** Index of this instance among those shown for the command (1 = first). */
    instanceNumber: number
    finishedAt: Date
    /** Which bridge process found it: solution ids restart with each process. */
    generation: number
    /** How it was found from the previous solution; absent for a command's first solution. */
    enumeratedBy?: EnumerateMode
    /** The metamodel rather than an instance. */
    isMetamodel?: boolean
}

/** Alloy adds this command to a model that has none (CompModule.addDefaultCommand). */
const DEFAULT_COMMAND: ScannedCommand = { index: 0, kind: 'run', name: 'Default', line: -1, character: 0, text: 'run {} (default command)' };

export interface AnalyzerListener {
    /** The message pane changed; `reveal` when a new execution starts. */
    onRuns(runs: readonly RunRecord[], reveal: boolean): void
    /** A command found an instance and the user wants it shown right away. */
    onAutoVisualize(entry: ResultEntry): void
    onBusy(busy: boolean, label?: string): void
}

const MAX_RUNS = 200;

export class Analyzer implements vscode.Disposable {
    private bridge: Bridge | undefined;
    private info: BridgeInfo | undefined;
    private starting: Promise<Bridge | undefined> | undefined;
    private readonly diagnostics = vscode.languages.createDiagnosticCollection('alloy-analyzer');
    private readonly corePrimary = vscode.window.createTextEditorDecorationType({
        backgroundColor: new vscode.ThemeColor('diffEditor.removedTextBackground'),
        overviewRulerColor: new vscode.ThemeColor('editorError.foreground'),
        overviewRulerLane: vscode.OverviewRulerLane.Right
    });
    private readonly coreSecondary = vscode.window.createTextEditorDecorationType({
        backgroundColor: new vscode.ThemeColor('editor.findMatchHighlightBackground')
    });
    private coreRanges = new Map<string, { primary: vscode.Range[], secondary: vscode.Range[] }>();
    private readonly statusBar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 100);
    private readonly disposables: vscode.Disposable[] = [];
    private entries: ResultEntry[] = [];
    private nextEntryId = 1;
    private runs: RunRecord[] = [];
    private nextRunId = 1;
    private nextBatch = 1;
    private currentRun: RunRecord | undefined;
    /** Counts bridge processes; with the solution id it identifies the bridge's current solution. */
    private generation = 0;
    /** The solution the bridge holds (`generation:solutionId`), the only one that can be explored. */
    private currentSolution: string | undefined;
    private batchWarningsReported = false;
    /** The command executed last ("Execute Latest Command"). */
    private latest: { uri: string, command: ScannedCommand } | undefined;
    private running = false;
    private stopRequested = false;
    private listener: AnalyzerListener | undefined;

    constructor(private readonly context: vscode.ExtensionContext, private readonly log: vscode.OutputChannel) {
        this.statusBar.name = 'Alloy Analyzer';
        this.disposables.push(
            this.diagnostics, this.corePrimary, this.coreSecondary, this.statusBar,
            vscode.workspace.onDidChangeTextDocument(e => this.clearFor(e.document.uri)),
            vscode.window.onDidChangeVisibleTextEditors(() => this.applyCoreDecorations()),
            vscode.workspace.onDidChangeConfiguration(e => {
                if (['javaPath', 'jarPath', 'analyzer.maxMemory', 'analyzer.maxStack'].some(k => e.affectsConfiguration(`${CONFIG}.${k}`))) {
                    void this.restartBridge();
                }
            })
        );
    }

    setListener(listener: AnalyzerListener): void {
        this.listener = listener;
    }

    get results(): readonly ResultEntry[] {
        return this.entries;
    }

    get runRecords(): readonly RunRecord[] {
        return this.runs;
    }

    get isRunning(): boolean {
        return this.running;
    }

    entry(id: number): ResultEntry | undefined {
        return this.entries.find(e => e.id === id);
    }

    /** Whether the bridge still holds this result's solution, so it can be enumerated and evaluated. */
    isCurrent(entry: ResultEntry): boolean {
        return this.bridge?.isAlive === true && this.currentSolution === solutionKey(entry);
    }

    clearRuns(): void {
        if (this.running) return;
        this.runs = [];
        this.listener?.onRuns(this.runs, false);
    }

    dispose(): void {
        void this.bridge?.shutdown();
        this.disposables.forEach(d => d.dispose());
    }

    // ------------------------------------------------------------------ runtime

    async restartBridge(): Promise<void> {
        const old = this.bridge;
        this.bridge = undefined;
        this.info = undefined;
        this.currentSolution = undefined;
        old?.kill();
    }

    /** Starts the bridge if needed, guiding the user through a missing Java or Alloy jar. */
    async ensureBridge(interactive = true): Promise<Bridge | undefined> {
        if (this.bridge?.isAlive) return this.bridge;
        if (!this.starting) {
            this.starting = this.startBridge(interactive).finally(() => this.starting = undefined);
        }
        return this.starting;
    }

    private async startBridge(interactive: boolean): Promise<Bridge | undefined> {
        const config = vscode.workspace.getConfiguration(CONFIG);
        const java = await findJava(config.get<string>('javaPath'));
        if (!java) {
            if (interactive) void this.showSetupError(`Java ${MIN_JAVA_VERSION} or newer is required to run Alloy, but no Java runtime was found. Install one, or set "alloy.javaPath".`, 'alloy.javaPath');
            return undefined;
        }
        if (java.version < MIN_JAVA_VERSION) {
            if (interactive) void this.showSetupError(`Alloy needs Java ${MIN_JAVA_VERSION} or newer, but ${java.executable} is Java ${java.version}. Set "alloy.javaPath" to a newer Java.`, 'alloy.javaPath');
            return undefined;
        }
        const storage = this.context.globalStorageUri.fsPath;
        let jar = resolveAlloyJar(config.get<string>('jarPath'), storage);
        if (!jar) {
            if (!interactive) return undefined;
            const picked = await this.promptForJar();
            if (!picked) return undefined;
            jar = { path: picked, source: 'downloaded' };
        }
        if (!fs.existsSync(jar.path)) {
            if (interactive) void this.showSetupError(`The Alloy jar "${jar.path}" does not exist. Check "alloy.jarPath".`, 'alloy.jarPath');
            return undefined;
        }
        const bridgeJar = this.context.asAbsolutePath(path.join('out', 'bridge', 'alloy-bridge.jar'));
        if (!fs.existsSync(bridgeJar)) {
            if (interactive) void vscode.window.showErrorMessage(`The extension is missing ${bridgeJar}. Rebuild it with a JDK installed (npm run build).`);
            return undefined;
        }
        const launch = {
            java: java.executable,
            alloyJar: jar.path,
            bridgeJar,
            maxMemoryMb: config.get<number>('analyzer.maxMemory', 2048),
            stackKb: config.get<number>('analyzer.maxStack', 8192)
        };
        this.log.appendLine(`[bridge] Starting: Java ${java.version} (${java.executable}), Alloy jar ${jar.path}`);
        const bridge = new Bridge(
            launch,
            text => this.onBridgeLog(text),
            text => this.logStderr(text),
            (b, code) => {
                if (this.bridge === b) {
                    this.bridge = undefined;
                    this.info = undefined;
                    if (!this.stopRequested && code !== 0 && code !== null) this.log.appendLine(`[bridge] Exited with code ${code}.`);
                }
            }
        );
        try {
            const info = await bridge.info();
            this.info = info;
            this.bridge = bridge;
            this.generation++;
            this.currentSolution = undefined;
            const solvers = info.solvers.filter(s => s.present && !s.transformer).map(s => s.id).join(', ');
            this.log.appendLine(`[bridge] Alloy ${info.alloyVersion} on Java ${info.javaVersion}. Solvers available: ${solvers}`);
            return bridge;
        } catch (error) {
            bridge.kill();
            const message = error instanceof Error ? error.message : String(error);
            this.log.appendLine(`[bridge] Failed to start: ${message}`);
            if (interactive) {
                void this.showSetupError(`Could not start Alloy with "${jar.path}". Is it an Alloy 6 jar? ${message}`, 'alloy.jarPath');
            }
            return undefined;
        }
    }

    /** Progress from the solver goes to the log and to the execution's message. */
    private onBridgeLog(text: string): void {
        this.log.appendLine(text);
        const run = this.currentRun;
        if (run && !text.startsWith('Executing ')) {
            run.lines.push(text.trim());
            this.listener?.onRuns(this.runs, false);
        }
    }

    private logStderr(text: string): void {
        if (vscode.workspace.getConfiguration(CONFIG).get<boolean>('analyzer.showJavaLog', false)) {
            this.log.append(text);
        }
    }

    private async showSetupError(message: string, setting: string): Promise<void> {
        const choice = await vscode.window.showErrorMessage(message, 'Open Settings');
        if (choice) await vscode.commands.executeCommand('workbench.action.openSettings', setting);
    }

    /** Asks how to get an Alloy jar; returns its path, or undefined if the user cancelled. */
    async promptForJar(): Promise<string | undefined> {
        const download = `Download Alloy ${ALLOY_RELEASE.version}`;
        const select = 'Select Alloy Jar…';
        const choice = await vscode.window.showInformationMessage(
            'Running Alloy commands needs the Alloy Analyzer jar (org.alloytools.alloy.dist.jar). Download the official release from GitHub (about 21 MB), or select a jar you already have.',
            { modal: true },
            download,
            select
        );
        if (choice === download) return this.downloadJar();
        if (choice === select) return this.selectJar();
        return undefined;
    }

    async downloadJar(): Promise<string | undefined> {
        const storage = this.context.globalStorageUri.fsPath;
        try {
            const file = await vscode.window.withProgress({
                location: vscode.ProgressLocation.Notification,
                title: `Downloading Alloy ${ALLOY_RELEASE.version}`,
                cancellable: true
            }, async (progress, token) => {
                let last = 0;
                return downloadAlloy(storage, fraction => {
                    const pct = Math.floor(fraction * 100);
                    if (pct > last) {
                        progress.report({ increment: pct - last, message: `${pct}%` });
                        last = pct;
                    }
                }, () => token.isCancellationRequested);
            });
            this.log.appendLine(`[setup] Downloaded Alloy ${ALLOY_RELEASE.version} to ${file} (SHA-256 verified).`);
            const config = vscode.workspace.getConfiguration(CONFIG);
            if (config.get<string>('jarPath')?.trim()) {
                const use = await vscode.window.showInformationMessage(
                    `Alloy ${ALLOY_RELEASE.version} was downloaded, but "alloy.jarPath" points to another jar. Use the downloaded one?`, 'Use Downloaded', 'Keep Setting');
                if (use === 'Use Downloaded') await config.update('jarPath', undefined, vscode.ConfigurationTarget.Global);
            }
            await this.restartBridge();
            return file;
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            void vscode.window.showErrorMessage(`Downloading Alloy failed: ${message}`);
            return undefined;
        }
    }

    async selectJar(): Promise<string | undefined> {
        const picked = await vscode.window.showOpenDialog({
            canSelectMany: false,
            openLabel: 'Use this Alloy jar',
            filters: { 'Java archive': ['jar'] }
        });
        if (!picked?.[0]) return undefined;
        const file = picked[0].fsPath;
        await vscode.workspace.getConfiguration(CONFIG).update('jarPath', file, vscode.ConfigurationTarget.Global);
        await this.restartBridge();
        return file;
    }

    /** Lets the user choose among the solvers this jar provides on this platform. */
    async selectSolver(): Promise<void> {
        const bridge = await this.ensureBridge();
        if (!bridge || !this.info) return;
        const config = vscode.workspace.getConfiguration(CONFIG);
        const current = readAnalyzerOptions(k => config.get(k)).solver;
        const items = this.info.solvers
            .sort((a, b) => Number(b.present) - Number(a.present) || Number(a.transformer) - Number(b.transformer))
            .map(s => ({
                label: `${s.id === current ? '$(check) ' : ''}${s.id}`,
                id: s.id,
                description: s.transformer
                    ? 'writes the problem to a file instead of solving'
                    : [s.present ? '' : 'not available', s.prover ? 'unsat core' : '', s.unbounded ? 'unbounded temporal' : '', s.incremental ? '' : 'no enumeration'].filter(Boolean).join(' · '),
                detail: s.name !== s.id ? s.name : undefined,
                present: s.present
            }));
        const pick = await vscode.window.showQuickPick(items, { title: `SAT solver (Alloy ${this.info.alloyVersion})`, placeHolder: 'Solvers marked "not available" are not included in this Alloy jar for this platform.' });
        if (!pick) return;
        if (!pick.present) {
            void vscode.window.showWarningMessage(`The solver "${pick.id}" is not available with this Alloy jar on this platform.`);
            return;
        }
        await config.update('analyzer.solver', pick.id, vscode.ConfigurationTarget.Global);
    }

    // ------------------------------------------------------------------ commands

    /** Commands of a document for code lenses and the picker (no Java needed). */
    commandsOf(document: vscode.TextDocument): ScannedCommand[] {
        return scanCommands(document.getText());
    }

    async pickAndExecute(document: vscode.TextDocument | undefined): Promise<void> {
        if (!document) return;
        const commands = this.commandsOf(document);
        if (commands.length === 0) {
            void vscode.window.showInformationMessage('This model has no run or check commands.');
            return;
        }
        const items: (vscode.QuickPickItem & { command?: ScannedCommand, all?: boolean })[] = commands.map(c => ({
            label: `${c.kind === 'run' ? '$(play)' : '$(check)'} ${c.text}`,
            description: `line ${c.line + 1}`,
            command: c
        }));
        if (commands.length > 1) items.push({ label: '$(run-all) Execute all commands', all: true });
        const pick = await vscode.window.showQuickPick(items, { title: 'Execute Alloy command', matchOnDescription: true });
        if (!pick) return;
        if (pick.all) await this.executeAll(document);
        else if (pick.command) await this.execute(document, pick.command.line);
    }

    /** Executes the command at a 0-based line (or the first command). */
    /**
     * Executes the command at a 0-based line, or the first command. A model without
     * commands gets Alloy's default command (run {} with the default scope).
     */
    async execute(document: vscode.TextDocument, line?: number): Promise<ResultEntry | undefined> {
        const commands = this.commandsOf(document);
        if (commands.length === 0) return this.runCommands(document, [DEFAULT_COMMAND]).then(entries => entries[0]);
        const command = line === undefined ? commands[0] : commands.find(c => c.line === line);
        if (!command) {
            // The model changed since the code lens was computed: don't run another command by surprise.
            void vscode.window.showWarningMessage(`There is no run or check command on line ${line! + 1} any more. Execute it again from its code lens.`);
            return undefined;
        }
        return this.runCommands(document, [command]).then(entries => entries[0]);
    }

    async executeAll(document: vscode.TextDocument): Promise<void> {
        const commands = this.commandsOf(document);
        await this.runCommands(document, commands.length > 0 ? commands : [DEFAULT_COMMAND]);
    }

    /**
     * "Execute Latest Command": the command executed last, found again in its model
     * even if lines moved; with none yet, the first command of the active model.
     */
    async executeLatest(active: vscode.TextDocument | undefined): Promise<void> {
        const latest = this.latest;
        if (!latest) {
            if (active) await this.execute(active);
            else void vscode.window.showInformationMessage('No Alloy command has been executed yet. Open a model and execute a command.');
            return;
        }
        const document = await vscode.workspace.openTextDocument(vscode.Uri.parse(latest.uri));
        const commands = this.commandsOf(document);
        if (latest.command === DEFAULT_COMMAND && commands.length === 0) {
            await this.runCommands(document, [DEFAULT_COMMAND]);
            return;
        }
        const same = (c: ScannedCommand) => c.text === latest.command.text;
        const command = commands.find(c => c.line === latest.command.line && same(c))
            ?? commands.find(same)
            ?? (latest.command.name ? commands.find(c => c.name === latest.command.name && c.kind === latest.command.kind) : undefined);
        if (!command) {
            void vscode.window.showWarningMessage(`The latest command (${latest.command.text}) is no longer in ${path.basename(document.uri.path)}.`);
            return;
        }
        await this.runCommands(document, [command]);
    }

    /** "Show Metamodel": the model's sigs and fields as a graph. */
    async showMetamodel(document: vscode.TextDocument): Promise<void> {
        if (this.running) {
            void vscode.window.showWarningMessage('An Alloy analysis is running. Stop it first.');
            return;
        }
        const bridge = await this.ensureBridge();
        if (!bridge) return;
        const config = vscode.workspace.getConfiguration(CONFIG);
        const options = readAnalyzerOptions(k => config.get(k));
        const file = this.fileFor(document);
        const run: RunRecord = {
            id: this.nextRunId++, batch: this.nextBatch++, fileName: path.basename(document.uri.path),
            startedAt: new Date().toLocaleTimeString(), commandText: 'Show metamodel', isCheck: false, lines: [], status: 'running'
        };
        this.runs.push(run);
        this.listener?.onRuns(this.runs, true);
        try {
            const { xml, durationMs } = await bridge.metamodel(file, this.openModelTexts(document, file), options);
            const result: SolvedResult = {
                status: 'solved', solutionId: -1, satisfiable: true, incremental: false, durationMs, xml, texts: [],
                command: { label: 'metamodel', check: false, text: 'Metamodel', expects: -1, pos: null }
            };
            const entry: ResultEntry = {
                id: this.nextEntryId++, file, solutionId: -1, result, instanceNumber: 1, finishedAt: new Date(),
                generation: this.generation, isMetamodel: true
            };
            this.entries.push(entry);
            run.status = 'metamodel';
            run.entryId = entry.id;
            run.durationMs = durationMs;
            this.listener?.onRuns(this.runs, false);
            this.listener?.onAutoVisualize(entry);
        } catch (error) {
            this.reportError(document, error, run);
            this.listener?.onRuns(this.runs, false);
        }
    }

    stop(): void {
        if (!this.running || !this.bridge) {
            void vscode.window.showInformationMessage('No Alloy analysis is running.');
            return;
        }
        this.stopRequested = true;
        this.log.appendLine('Stop requested. Stopping the analysis...');
        // The bridge solves on its only thread: stopping means restarting it.
        this.bridge.kill();
        this.bridge = undefined;
        this.currentSolution = undefined;
    }

    private async runCommands(document: vscode.TextDocument, commands: ScannedCommand[]): Promise<ResultEntry[]> {
        if (this.running) {
            void vscode.window.showWarningMessage('An Alloy analysis is already running. Stop it first.');
            return [];
        }
        const bridge = await this.ensureBridge();
        if (!bridge) return [];
        const config = vscode.workspace.getConfiguration(CONFIG);
        const options = readAnalyzerOptions(k => config.get(k));
        const file = this.fileFor(document);
        const files = this.openModelTexts(document, file);
        // Results of earlier runs (errors, warnings, cores) may be in any file of the model.
        this.diagnostics.clear();
        this.coreRanges.clear();
        this.applyCoreDecorations();
        this.batchWarningsReported = false;
        this.running = true;
        this.stopRequested = false;
        void vscode.commands.executeCommand('setContext', 'alloy.running', true);
        this.log.appendLine('');
        this.log.appendLine(`=== ${path.basename(file)} — ${new Date().toLocaleString()} (${describeOptions(options)})`);
        if (commands.length === 1) this.latest = { uri: document.uri.toString(), command: commands[0] };
        const batch = this.nextBatch++;
        const entries: ResultEntry[] = [];
        let first = true;
        try {
            await vscode.window.withProgress({
                location: vscode.ProgressLocation.Window,
                title: 'Alloy'
            }, async progress => {
                for (const command of commands) {
                    if (this.stopRequested) break;
                    progress.report({ message: command.text });
                    this.setStatus(`$(sync~spin) Alloy: ${command.kind} ${command.name || ''}`.trim(), `Executing ${command.text}. Click to show the results.`);
                    this.listener?.onBusy(true, command.text);
                    const run = this.startRun(batch, file, document, command);
                    this.listener?.onRuns(this.runs, first);
                    first = false;
                    const entry = await this.executeOne(bridge, document, file, files, command, options, run);
                    this.currentRun = undefined;
                    this.listener?.onRuns(this.runs, false);
                    if (entry) {
                        entries.push(entry);
                        if (commands.length === 1 && entry.result.satisfiable && config.get<boolean>('analyzer.autoVisualize', false)) {
                            this.listener?.onAutoVisualize(entry);
                        }
                    } else if (this.stopRequested || run.status === 'warnings' || run.status === 'stopped' || !bridge.isAlive) {
                        // Like the Analyzer, Execute All goes on after a failed command, but not
                        // when warnings block the model or the analysis was stopped.
                        break;
                    }
                }
            });
        } finally {
            if (this.currentRun) {
                this.currentRun.status = 'stopped';
                this.currentRun = undefined;
                this.listener?.onRuns(this.runs, false);
            }
            this.running = false;
            this.listener?.onBusy(false);
            void vscode.commands.executeCommand('setContext', 'alloy.running', false);
            const last = entries[entries.length - 1];
            const lastRun = this.runs[this.runs.length - 1];
            if (this.stopRequested) this.setStatus('$(debug-stop) Alloy: stopped', 'The analysis was stopped', 'warning');
            else if (lastRun?.status === 'error') this.setStatus('$(error) Alloy: error', `${lastRun.error?.message ?? 'Error'} Click to show the results.`);
            else if (lastRun?.status === 'transformed') this.setStatus('$(file) Alloy: file written', `File written to ${lastRun.outputPath}. Click to show the results.`);
            else if (last) this.setStatus(`${outcome(last.result).icon} Alloy: ${outcome(last.result).short}`, `${outcome(last.result).long} Click to show the results.`);
            else this.statusBar.hide();
        }
        return entries;
    }

    private startRun(batch: number, file: string, document: vscode.TextDocument, command: ScannedCommand): RunRecord {
        const run: RunRecord = {
            id: this.nextRunId++,
            batch,
            fileName: path.basename(document.uri.scheme === 'file' ? file : document.uri.path),
            startedAt: new Date().toLocaleTimeString(),
            commandText: command.text,
            isCheck: command.kind === 'check',
            commandPos: command.line >= 0
                ? { file: document.uri.scheme === 'file' ? file : '', line: command.line + 1, col: command.character + 1, line2: command.line + 1, col2: command.character + 1 }
                : undefined,
            lines: [],
            status: 'running'
        };
        this.runs.push(run);
        if (this.runs.length > MAX_RUNS) this.runs.splice(0, this.runs.length - MAX_RUNS);
        this.currentRun = run;
        return run;
    }

    private async executeOne(bridge: Bridge, document: vscode.TextDocument, file: string, files: Record<string, string>, command: ScannedCommand, options: AnalyzerOptions, run: RunRecord): Promise<ResultEntry | undefined> {
        // The bridge drops its solution when it starts a new command.
        this.currentSolution = undefined;
        try {
            const tempDirectory = path.join(this.context.globalStorageUri.fsPath, 'output');
            const result = await bridge.execute({ file, files, line: command.line + 1, index: command.index, options, tempDirectory });
            if (result.status === 'warnings') {
                this.reportWarnings(document, result.warnings);
                run.status = 'warnings';
                run.warnings = result.warnings.map(w => ({ message: w.message, pos: this.sourcePos(w.pos, document) }));
                this.log.appendLine(`Analysis stopped: ${result.warnings.length} warning(s). Fix them, or enable "alloy.analyzer.allowWarnings".`);
                return undefined;
            }
            // Every command re-parses the model: report its warnings once per batch.
            if (result.warnings?.length && !this.batchWarningsReported) {
                this.batchWarningsReported = true;
                this.reportWarnings(document, result.warnings);
                run.warnings = result.warnings.map(w => ({ message: w.message, pos: this.sourcePos(w.pos, document) }));
            }
            if (result.status === 'transformed') {
                run.status = 'transformed';
                run.outputPath = result.output;
                run.commandText = result.command.text;
                run.label = result.command.label;
                run.durationMs = result.durationMs;
                this.log.appendLine(`   File written to ${result.output}. ${result.durationMs}ms.`);
                return undefined;
            }
            const entry = this.addEntry(file, result, 1);
            run.commandText = result.command.text;
            run.label = result.command.label;
            run.isCheck = result.command.check;
            run.expects = result.command.expects;
            run.commandPos = this.sourcePos(result.command.pos, document) ?? run.commandPos;
            run.durationMs = result.durationMs;
            run.entryId = entry.id;
            run.status = result.satisfiable ? 'sat' : 'unsat';
            if (!result.satisfiable) {
                // As in the Analyzer, the core is highlighted when its link is clicked.
                const located = result.core?.primary.length ?? 0;
                run.coreSize = located > 0 ? (result.coreMinimized?.after ?? located) : 0;
                if (located > 0 && result.coreMinimized && result.coreMinimized.before > result.coreMinimized.after) {
                    run.coreBefore = result.coreMinimized.before;
                }
                if (!run.coreSize) run.noCoreReason = result.coreAvailable ? 'No unsat core is available in this case.' : this.noCoreHint(options.solver);
            }
            this.logResult(result);
            return entry;
        } catch (error) {
            this.reportError(document, error, run);
            return undefined;
        }
    }

    // ------------------------------------------------------------------ enumeration & evaluator

    async enumerate(entry: ResultEntry, mode: EnumerateMode, state: number): Promise<ResultEntry | 'exhausted' | undefined> {
        if (!this.isCurrent(entry)) {
            void vscode.window.showWarningMessage('Only the most recent solution can be enumerated. Execute the command again.');
            return undefined;
        }
        if (this.running) return undefined;
        const bridge = this.bridge!;
        this.running = true;
        void vscode.commands.executeCommand('setContext', 'alloy.running', true);
        this.listener?.onBusy(true, labelOf(mode));
        try {
            const result = await bridge.enumerate(entry.solutionId, mode, state);
            if (result.status === 'exhausted') {
                this.log.appendLine(`${labelOf(mode)}: there are no more satisfying instances.`);
                return 'exhausted';
            }
            const next = this.addEntry(entry.file, result, entry.instanceNumber + 1, mode);
            this.log.appendLine(`${labelOf(mode)}: instance ${next.instanceNumber} of "${result.command.text}" (${result.durationMs}ms).`);
            return next;
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            void vscode.window.showErrorMessage(`Alloy: ${message}`);
            return undefined;
        } finally {
            this.running = false;
            void vscode.commands.executeCommand('setContext', 'alloy.running', false);
            this.listener?.onBusy(false);
        }
    }

    async evaluate(entry: ResultEntry, expr: string, state: number): Promise<{ value?: string, error?: string }> {
        if (!this.isCurrent(entry)) return { error: 'Only the most recent solution can be evaluated. Execute the command again.' };
        if (this.running) return { error: 'The analyzer is busy.' };
        try {
            return { value: (await this.bridge!.eval(entry.solutionId, expr, state)).value };
        } catch (error) {
            return { error: error instanceof Error ? error.message : String(error) };
        }
    }

    // ------------------------------------------------------------------ links in the message pane

    /** The "Core" link: highlights the unsat core of a result in the editor. */
    async revealCore(entryId: number): Promise<void> {
        const entry = this.entry(entryId);
        if (!entry?.result.core) return;
        this.showCore(entry.result);
        const first = entry.result.core.primary[0];
        if (first) await this.revealPos(first);
    }

    /** Opens a source position (a Predicate/Assertion, error or warning link). */
    async revealPos(pos: SourcePos): Promise<void> {
        if (!pos.file) return;
        const range = toRange(pos);
        await vscode.window.showTextDocument(vscode.Uri.file(pos.file), { selection: range, viewColumn: vscode.ViewColumn.One, preserveFocus: false });
    }

    /** Opens a file written by a transformer solver. */
    async openOutput(file: string): Promise<void> {
        if (!fs.existsSync(file)) {
            void vscode.window.showWarningMessage(`${file} no longer exists.`);
            return;
        }
        await vscode.window.showTextDocument(vscode.Uri.file(file), { preview: true, viewColumn: vscode.ViewColumn.One });
    }

    /** Why there is no core, naming the solvers of this jar that would give one. */
    private noCoreHint(solver: string): string {
        const provers = this.info?.solvers.filter(s => s.prover && s.present).map(s => s.id) ?? [];
        return provers.length > 0
            ? `No unsat core: the solver "${solver}" does not produce one. Choose ${provers.join(' or ')} for unsat cores.`
            : `No unsat core: the solver "${solver}" does not produce one, and this Alloy jar has no solver with unsat cores on this platform.`;
    }

    private addEntry(file: string, result: SolvedResult, instanceNumber: number, enumeratedBy?: EnumerateMode): ResultEntry {
        const entry: ResultEntry = {
            id: this.nextEntryId++, file, solutionId: result.solutionId, result, instanceNumber, finishedAt: new Date(),
            generation: this.generation, enumeratedBy
        };
        this.currentSolution = solutionKey(entry);
        this.entries.push(entry);
        if (this.entries.length > MAX_RUNS) this.entries.splice(0, this.entries.length - MAX_RUNS);
        return entry;
    }

    private logResult(result: SolvedResult): void {
        this.log.appendLine(`   ${outcome(result).long} ${result.durationMs}ms.`);
        if (!result.satisfiable && result.core && result.core.primary.length > 0) {
            this.log.appendLine(`   Core contains ${result.core.primary.length} top-level formulas.`);
        }
    }

    // ------------------------------------------------------------------ diagnostics & core

    private reportError(document: vscode.TextDocument, error: unknown, run: RunRecord): void {
        if (error instanceof BridgeExitedError) {
            run.status = 'stopped';
            if (!error.killed) {
                run.status = 'error';
                run.error = { message: error.message, kind: 'bridge' };
                this.log.appendLine(error.message);
            }
            return;
        }
        const message = error instanceof Error ? error.message : String(error);
        this.log.appendLine(`   Error: ${message}`);
        run.status = 'error';
        if (error instanceof BridgeError) {
            run.error = { message, kind: error.kind, pos: this.sourcePos(error.pos, document) };
            if (error.pos) {
                const uri = this.uriFor(error.pos.file, document);
                const diagnostic = new vscode.Diagnostic(toRange(error.pos), message, vscode.DiagnosticSeverity.Error);
                diagnostic.source = 'Alloy Analyzer';
                this.diagnostics.set(uri, [...(this.diagnostics.get(uri) ?? []), diagnostic]);
            }
        } else {
            run.error = { message, kind: 'fatal' };
        }
    }

    private reportWarnings(document: vscode.TextDocument, warnings: BridgeWarning[]): void {
        const byUri = new Map<string, { uri: vscode.Uri, list: vscode.Diagnostic[] }>();
        for (const w of warnings) {
            this.log.appendLine(`   Warning: ${w.message}`);
            if (!w.pos) continue;
            const uri = this.uriFor(w.pos.file, document);
            const d = new vscode.Diagnostic(toRange(w.pos), w.message, vscode.DiagnosticSeverity.Warning);
            d.source = 'Alloy Analyzer';
            const bucket = byUri.get(uri.toString()) ?? { uri, list: [...(this.diagnostics.get(uri) ?? [])] };
            bucket.list.push(d);
            byUri.set(uri.toString(), bucket);
        }
        for (const { uri, list } of byUri.values()) this.diagnostics.set(uri, list);
    }

    private showCore(result: SolvedResult): void {
        this.coreRanges.clear();
        if (!result.core) {
            this.applyCoreDecorations();
            return;
        }
        const add = (p: Pos, kind: 'primary' | 'secondary') => {
            const key = vscode.Uri.file(p.file).toString();
            const entry = this.coreRanges.get(key) ?? { primary: [], secondary: [] };
            entry[kind].push(toRange(p));
            this.coreRanges.set(key, entry);
        };
        result.core.primary.forEach(p => add(p, 'primary'));
        result.core.secondary.forEach(p => add(p, 'secondary'));
        this.applyCoreDecorations();
    }

    private applyCoreDecorations(): void {
        for (const editor of vscode.window.visibleTextEditors) {
            const ranges = this.coreRanges.get(editor.document.uri.toString());
            editor.setDecorations(this.corePrimary, ranges?.primary ?? []);
            editor.setDecorations(this.coreSecondary, ranges?.secondary ?? []);
        }
    }

    private clearFor(uri: vscode.Uri): void {
        if (this.running) return;
        if (this.coreRanges.delete(uri.toString())) this.applyCoreDecorations();
        if (this.diagnostics.has(uri)) this.diagnostics.delete(uri);
    }

    private setStatus(text: string, tooltip: string, kind?: 'warning'): void {
        this.statusBar.text = text;
        this.statusBar.tooltip = tooltip;
        this.statusBar.command = 'alloy.showResults';
        this.statusBar.backgroundColor = kind === 'warning' ? new vscode.ThemeColor('statusBarItem.warningBackground') : undefined;
        this.statusBar.show();
    }

    // ------------------------------------------------------------------ files

    /** The path the bridge parses; unsaved or untitled models get a temporary file. */
    private fileFor(document: vscode.TextDocument): string {
        if (document.uri.scheme === 'file') return document.uri.fsPath;
        const dir = path.join(os.tmpdir(), 'vscode-alloy');
        fs.mkdirSync(dir, { recursive: true });
        const name = path.basename(document.uri.path).replace(/[^A-Za-z0-9_.-]/g, '_') || 'untitled';
        const file = path.join(dir, name.endsWith('.als') ? name : `${name}.als`);
        fs.writeFileSync(file, document.getText());
        return file;
    }

    /** Texts of open Alloy editors, so the analysis sees unsaved edits (also in imported modules). */
    private openModelTexts(main: vscode.TextDocument, mainFile: string): Record<string, string> {
        const files: Record<string, string> = { [mainFile]: main.getText() };
        for (const doc of vscode.workspace.textDocuments) {
            if (doc !== main && doc.uri.scheme === 'file' && doc.languageId === 'alloy') files[doc.uri.fsPath] = doc.getText();
        }
        return files;
    }

    private uriFor(file: string, fallback: vscode.TextDocument): vscode.Uri {
        if (!file) return fallback.uri;
        if (fallback.uri.scheme !== 'file' && path.dirname(file) === path.join(os.tmpdir(), 'vscode-alloy')) return fallback.uri;
        return vscode.Uri.file(file);
    }

    /** A bridge position for the webview; untitled models have no file to open. */
    private sourcePos(p: Pos | null | undefined, document: vscode.TextDocument): SourcePos | undefined {
        if (!p) return undefined;
        const uri = this.uriFor(p.file, document);
        return { file: uri.scheme === 'file' ? uri.fsPath : '', line: p.line, col: p.col, line2: p.line2, col2: p.col2 };
    }
}

function toRange(p: Pos | SourcePos): vscode.Range {
    // Alloy positions are 1-based and the end column is inclusive.
    const start = new vscode.Position(Math.max(0, p.line - 1), Math.max(0, p.col - 1));
    const end = new vscode.Position(Math.max(0, p.line2 - 1), Math.max(0, p.col2));
    return new vscode.Range(start, end.isBefore(start) ? start : end);
}

function solutionKey(entry: ResultEntry): string {
    return `${entry.generation}:${entry.solutionId}`;
}

function labelOf(mode: EnumerateMode): string {
    return { next: 'New solution', config: 'New configuration', trace: 'New trace', init: 'New initial state', fork: 'New fork' }[mode];
}

/** The Analyzer's ", as expected" / ", contrary to expectation" for a command's "expect". */
export function expectation(expects: number | undefined, satisfiable: boolean): string {
    if (expects === undefined || expects < 0) return '';
    return (expects === 1) === satisfiable ? ', as expected' : ', contrary to expectation';
}

/** How the Analyzer phrases a result. */
export function outcome(r: SolvedResult): { short: string, long: string, icon: string } {
    const check = r.command.check;
    const sat = r.satisfiable;
    const expected = expectation(r.command.expects, sat);
    const short = check ? (sat ? 'counterexample' : 'no counterexample') : (sat ? 'instance' : 'no instance');
    const long = check
        ? (sat ? `Counterexample found. Assertion ${r.command.label} is invalid${expected}.` : `No counterexample found. Assertion ${r.command.label} may be valid${expected}.`)
        : (sat ? `Instance found. Predicate ${r.command.label} is consistent${expected}.` : `No instance found. Predicate ${r.command.label} may be inconsistent${expected}.`);
    const icon = expected === ', contrary to expectation' ? '$(warning)' : check ? (sat ? '$(error)' : '$(pass)') : (sat ? '$(pass)' : '$(circle-slash)');
    return { short, long, icon };
}

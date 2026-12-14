/**
 * Client for the Java bridge (bridge/src/.../AlloyBridge.java): one JSON
 * message per line over stdin/stdout. Requests are answered in order; the
 * bridge handles one at a time, so cancelling means killing the process.
 */
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import * as path from 'node:path';

export interface Pos {
    file: string
    line: number
    col: number
    line2: number
    col2: number
}

export interface BridgeSolver {
    id: string
    name: string
    type: string
    present: boolean
    prover: boolean
    incremental: boolean
    unbounded: boolean
    transformer: boolean
}

export interface BridgeInfo {
    protocol: string
    alloyVersion: string
    javaVersion: string
    solvers: BridgeSolver[]
}

export interface BridgeCommand {
    index?: number
    label: string
    check: boolean
    text: string
    expects: number
    pos: Pos | null
}

export interface BridgeWarning {
    message: string
    pos: Pos | null
}

export interface SolvedResult {
    status: 'solved'
    solutionId: number
    command: BridgeCommand
    satisfiable: boolean
    incremental: boolean
    durationMs: number
    traceLength?: number
    loopState?: number
    hasConfigs?: boolean
    xml?: string
    /** A4Solution.toString(state) for each state, as the visualizer's Text view shows them. */
    texts?: string[]
    /** A4Solution.format(state) for each state: Alloy's tables, as the visualizer's Table view. */
    tables?: string[]
    core?: { primary: Pos[], secondary: Pos[] }
    /** Top-level formulas in the unsat core before and after minimization. */
    coreMinimized?: { before: number, after: number }
    coreAvailable?: boolean
    warnings?: BridgeWarning[]
}

/** A transformer solver (CNF, KK, electrod.elo) wrote a file instead of solving. */
export interface TransformedResult {
    status: 'transformed'
    output: string
    command: BridgeCommand
    durationMs: number
    warnings?: BridgeWarning[]
}

export type ExecuteResult =
    | SolvedResult
    | TransformedResult
    | { status: 'warnings', warnings: BridgeWarning[] };

export type EnumerateResult =
    | SolvedResult
    | { status: 'exhausted', solutionId: number, durationMs: number };

export type EnumerateMode = 'next' | 'config' | 'trace' | 'init' | 'fork';

/** An error reported by Alloy (syntax/type error with a position) or by the bridge. */
export class BridgeError extends Error {
    constructor(message: string, readonly kind: string, readonly pos: Pos | null) {
        super(message);
        this.name = 'BridgeError';
    }
}

export class BridgeExitedError extends Error {
    constructor(message: string, readonly killed: boolean) {
        super(message);
        this.name = 'BridgeExitedError';
    }
}

export interface BridgeLaunch {
    java: string
    alloyJar: string
    bridgeJar: string
    /** Maximum heap in MB and thread stack in KB, like the Analyzer's memory options. */
    maxMemoryMb: number
    stackKb: number
}

/** The java command line that starts the bridge. */
export function bridgeArgs(launch: BridgeLaunch): string[] {
    return [
        `-Xmx${launch.maxMemoryMb}m`,
        `-Xss${launch.stackKb}k`,
        '-Djava.awt.headless=true',
        // The stack of the thread that solves, as the Analyzer's "maximum stack" option.
        `-Dalloy.bridge.stack=${launch.stackKb * 1024}`,
        '-Dorg.slf4j.simpleLogger.defaultLogLevel=warn',
        '-cp',
        [launch.alloyJar, launch.bridgeJar].join(path.delimiter),
        'de.buw.alloy.bridge.AlloyBridge'
    ];
}

interface Pending {
    resolve: (value: unknown) => void
    reject: (error: Error) => void
}

export class Bridge {
    private readonly process: ChildProcessWithoutNullStreams;
    private readonly pending = new Map<number, Pending>();
    private nextId = 1;
    private buffer = '';
    private stderrTail = '';
    private exited = false;
    private killed = false;
    private forceKillTimer: ReturnType<typeof setTimeout> | undefined;

    constructor(
        readonly launch: BridgeLaunch,
        private readonly onLog: (text: string) => void,
        private readonly onStderr: (text: string) => void,
        private readonly onExit: (bridge: Bridge, code: number | null) => void
    ) {
        this.process = spawn(launch.java, bridgeArgs(launch), { windowsHide: true });
        this.process.stdout.setEncoding('utf8');
        this.process.stderr.setEncoding('utf8');
        this.process.stdout.on('data', (chunk: string) => this.receive(chunk));
        this.process.stderr.on('data', (chunk: string) => {
            this.stderrTail = (this.stderrTail + chunk).slice(-4000);
            this.onStderr(chunk);
        });
        this.process.on('error', err => this.fail(new BridgeExitedError(`Could not start Java (${launch.java}): ${err.message}`, false)));
        this.process.on('close', code => {
            if (this.forceKillTimer) clearTimeout(this.forceKillTimer);
            const reason = this.killed
                ? 'The Alloy analysis was stopped.'
                : `The Alloy bridge exited (code ${code}).${this.stderrTail ? `\n${lastLines(this.stderrTail, 8)}` : ''}`;
            this.fail(new BridgeExitedError(reason, this.killed));
            this.onExit(this, code);
        });
    }

    get isAlive(): boolean {
        return !this.exited;
    }

    get isBusy(): boolean {
        return this.pending.size > 0;
    }

    info(): Promise<BridgeInfo> {
        return this.request('info', {}) as Promise<BridgeInfo>;
    }

    commands(file: string, files: Record<string, string>, options: object): Promise<{ commands: BridgeCommand[] }> {
        return this.request('commands', { file, files, options }) as Promise<{ commands: BridgeCommand[] }>;
    }

    execute(params: { file: string, files: Record<string, string>, line?: number, index?: number, options: object, tempDirectory?: string }): Promise<ExecuteResult> {
        return this.request('execute', params) as Promise<ExecuteResult>;
    }

    enumerate(solutionId: number, mode: EnumerateMode, state = 0): Promise<EnumerateResult> {
        return this.request('enumerate', { solutionId, mode, state }) as Promise<EnumerateResult>;
    }

    /** The metamodel XML of the model (A4SolutionWriter.writeMetamodel). */
    metamodel(file: string, files: Record<string, string>, options: object): Promise<{ xml: string, durationMs: number }> {
        return this.request('metamodel', { file, files, options }) as Promise<{ xml: string, durationMs: number }>;
    }

    eval(solutionId: number, expr: string, state: number): Promise<{ value: string }> {
        return this.request('eval', { solutionId, expr, state }) as Promise<{ value: string }>;
    }

    /**
     * Stops the bridge and any analysis in progress. The bridge handles "cancel" on
     * its main thread even while solving: it stops its child processes (electrod and
     * model checkers) and exits cleanly. If it does not, the process tree is killed.
     */
    kill(): void {
        if (this.exited || this.killed) return;
        this.killed = true;
        try {
            this.process.stdin.write('{"method":"cancel"}\n');
        } catch {
            // stdin already closed
        }
        this.forceKillTimer = setTimeout(() => this.forceKill(), 1500);
    }

    private forceKill(): void {
        if (this.exited) return;
        const pid = this.process.pid;
        if (process.platform === 'win32' && pid !== undefined) {
            // Also ends the bridge's child processes.
            spawn('taskkill', ['/pid', String(pid), '/T', '/F'], { windowsHide: true }).on('error', () => this.process.kill());
        } else {
            this.process.kill('SIGKILL');
        }
    }

    async shutdown(): Promise<void> {
        if (this.exited) return;
        const timer = setTimeout(() => this.kill(), 2000);
        try {
            await this.request('shutdown', {});
        } catch {
            // already gone
        } finally {
            clearTimeout(timer);
        }
    }

    private request(method: string, params: object): Promise<unknown> {
        if (this.exited) return Promise.reject(new BridgeExitedError('The Alloy bridge is not running.', false));
        const id = this.nextId++;
        return new Promise((resolve, reject) => {
            this.pending.set(id, { resolve, reject });
            this.process.stdin.write(JSON.stringify({ id, method, params }) + '\n');
        });
    }

    private receive(chunk: string): void {
        this.buffer += chunk;
        let newline: number;
        while ((newline = this.buffer.indexOf('\n')) >= 0) {
            const line = this.buffer.slice(0, newline).trim();
            this.buffer = this.buffer.slice(newline + 1);
            if (line) this.dispatch(line);
        }
    }

    private dispatch(line: string): void {
        let message: { id?: number, method?: string, params?: { text?: string }, result?: unknown, error?: { message: string, kind: string, pos: Pos | null } };
        try {
            message = JSON.parse(line);
        } catch {
            this.onStderr(`${line}\n`);
            return;
        }
        if (message.id === undefined || message.id === null) {
            if (message.method === 'log' && message.params?.text !== undefined) this.onLog(message.params.text);
            return;
        }
        const pending = this.pending.get(message.id);
        if (!pending) return;
        this.pending.delete(message.id);
        if (message.error) pending.reject(new BridgeError(message.error.message, message.error.kind, message.error.pos));
        else pending.resolve(message.result);
    }

    private fail(error: Error): void {
        this.exited = true;
        for (const p of this.pending.values()) p.reject(error);
        this.pending.clear();
    }
}

function lastLines(text: string, n: number): string {
    return text.trim().split(/\r?\n/).slice(-n).join('\n');
}

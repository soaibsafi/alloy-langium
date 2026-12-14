/** Messages between the extension and the Alloy Analyzer webview. Shared by both sides; no DOM types. */

export type EnumerateMode = 'next' | 'config' | 'trace' | 'init' | 'fork';

/** A source position, 1-based like Alloy's (end column inclusive). */
export interface SourcePos {
    file: string
    line: number
    col: number
    line2: number
    col2: number
}

export interface SolutionPayload {
    /** Identifies the result; a new id means a new instance. */
    entryId: number
    /** Alloy's solution XML (A4Solution.writeXML). */
    xml: string
    /** Alloy's text form of each state (A4Solution.toString(state)). */
    texts: string[]
    /** Alloy's tables of each state (A4Solution.format(state)), for the Table view. */
    tables: string[]
    commandText: string
    commandLabel: string
    isCheck: boolean
    outcome: string
    instanceNumber: number
    /** The solver can enumerate further solutions. */
    incremental: boolean
    /** This is the newest solution, so it can still be enumerated and evaluated. */
    current: boolean
    fileName: string
    /** The trace has static parts, so "New Config" can find something new (Alloy's hasConfigs). */
    hasConfigs: boolean
    /** How this solution was found from the previous one; absent for a command's first solution. */
    enumeratedBy?: EnumerateMode
    /** The metamodel (sigs and fields) rather than an instance. */
    isMetamodel?: boolean
}

/**
 * One executed command, as the Analyzer reports it in its message pane:
 * "Executing ...", the solver's statistics, then the outcome with links.
 */
export interface RunRecord {
    id: number
    /** Commands executed together (one "Execute" or "Execute All") share a batch. */
    batch: number
    fileName: string
    startedAt: string
    commandText: string
    isCheck: boolean
    /** Where the command is, for the Predicate/Assertion link. */
    commandPos?: SourcePos
    /** Progress lines from the solver (options, variables and clauses, minimization). */
    lines: string[]
    status: 'running' | 'sat' | 'unsat' | 'transformed' | 'metamodel' | 'error' | 'warnings' | 'stopped'
    /** The run/check label, e.g. the predicate or assertion name. */
    label?: string
    /** From the command's "expect": 1 satisfiable, 0 unsatisfiable, -1 none. */
    expects?: number
    durationMs?: number
    /** The result to show for the "Instance"/"Counterexample" and "Core" links. */
    entryId?: number
    /** Number of top-level formulas in the unsat core; 0 when there is none. */
    coreSize?: number
    /** The core's size before minimization, when it was minimized. */
    coreBefore?: number
    /** Why there is no core, when the command is unsatisfiable. */
    noCoreReason?: string
    /** The file a transformer solver (CNF, KK, electrod.elo) wrote. */
    outputPath?: string
    error?: { message: string, kind: string, pos?: SourcePos }
    warnings?: { message: string, pos?: SourcePos }[]
}

export type ToWebview =
    | { type: 'runs', runs: RunRecord[] }
    | { type: 'solution', solution: SolutionPayload }
    | { type: 'showResults' }
    | { type: 'busy', busy: boolean, label?: string }
    | { type: 'exhausted', mode: EnumerateMode }
    | { type: 'evalResult', requestId: number, value?: string, error?: string }
    | { type: 'confirmResult', requestId: number, ok: boolean }
    | { type: 'pickResult', requestId: number, value?: string }
    | { type: 'askResult', requestId: number, choice?: string }
    | { type: 'fileSaved', requestId: number, path?: string }
    | { type: 'fileOpened', requestId: number, path?: string, text?: string }
    /** A keyboard shortcut of the visualizer (Ctrl+N, Ctrl+T, ...), handled by the webview. */
    | { type: 'shortcut', mode: EnumerateMode }
    | { type: 'themes', themes: Record<string, unknown> };

export type FromWebview =
    | { type: 'ready' }
    | { type: 'showInstance', entryId: number }
    | { type: 'showCore', entryId: number }
    | { type: 'goto', pos: SourcePos }
    | { type: 'openFile', path: string }
    | { type: 'stop' }
    | { type: 'clearResults' }
    | { type: 'openSetting', id: string }
    | { type: 'enumerate', mode: EnumerateMode, state: number }
    | { type: 'eval', requestId: number, expr: string, state: number }
    | { type: 'confirm', requestId: number, message: string }
    | { type: 'alert', message: string }
    /** Saves to `path`, or asks where (proposing `fileName`); replies with fileSaved if requestId is set. */
    | { type: 'saveFile', fileName: string, data: string, encoding: 'utf8' | 'base64', requestId?: number, path?: string }
    | { type: 'pick', requestId: number, title: string, options: string[], defaultValue?: string }
    | { type: 'ask', requestId: number, message: string, buttons: string[] }
    | { type: 'openTextFile', requestId: number, title: string, extensions: string[] }
    | { type: 'saveTheme', signature: string, theme: unknown }
    | { type: 'showSource' };

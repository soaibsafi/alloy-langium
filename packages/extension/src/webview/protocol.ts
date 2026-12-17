/** Messages between the extension and the Alloy Analyzer webview. Shared by both sides; no DOM types. */

export type EnumerateMode = 'next' | 'config' | 'trace' | 'init' | 'fork';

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
    /** The solution this one was found from, for "Previous" (shown with showInstance). */
    previousEntryId?: number
    /** The solution already found from this one, so "Next" shows it instead of solving again. */
    nextEntryId?: number
    /** The metamodel (sigs and fields) rather than an instance. */
    isMetamodel?: boolean
    /** For the metamodel: the instance shown before it, to go back to (with showInstance). */
    instanceEntryId?: number
    /** For the metamodel: that instance is a counterexample. */
    instanceIsCheck?: boolean
}

export type ToWebview =
    | { type: 'solution', solution: SolutionPayload }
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
    /** Shows the output channel, where the results of executed commands are. */
    | { type: 'showOutput' }
    /** Shows the metamodel of the model of the shown instance. */
    | { type: 'showMetamodel' }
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

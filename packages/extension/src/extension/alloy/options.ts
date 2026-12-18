/**
 * Analyzer options, read from the `alloy.analyzer.*` settings. They mirror the
 * Alloy Analyzer's Options menu and are sent to the bridge with each execution.
 */

export interface AnalyzerOptions {
    solver: string
    symmetry: number
    skolemDepth: number
    unrolls: number
    noOverflow: boolean
    inferPartialInstance: boolean
    coreMinimization: number
    coreGranularity: number
    decompose: number
    decomposeThreads: number
    allowWarnings: boolean
    implicitThis: boolean
    recordKodkod: boolean
}

/** Same defaults as the Alloy Analyzer's preferences. */
export const DEFAULT_OPTIONS: AnalyzerOptions = {
    solver: 'sat4j',
    symmetry: 20,
    skolemDepth: 1,
    unrolls: -1,
    noOverflow: true,
    inferPartialInstance: false,
    coreMinimization: 2,
    coreGranularity: 0,
    decompose: 0,
    decomposeThreads: 4,
    allowWarnings: false,
    implicitThis: false,
    recordKodkod: false
};

const COMPLEXITY = { slow: 0, medium: 1, fast: 2 } as const;
const DECOMPOSE = { batch: 0, hybrid: 1, parallel: 2 } as const;

/** Reads the options through a settings accessor (`vscode.WorkspaceConfiguration.get` in the extension). */
export function readAnalyzerOptions(get: <T>(key: string) => T | undefined): AnalyzerOptions {
    const num = (key: string, def: number, min: number, max: number) => {
        const v = get<number>(key);
        return typeof v === 'number' && Number.isFinite(v) ? Math.min(max, Math.max(min, Math.round(v))) : def;
    };
    const bool = (key: string, def: boolean) => {
        const v = get<boolean>(key);
        return typeof v === 'boolean' ? v : def;
    };
    const choice = <M extends Record<string, number>>(key: string, map: M, def: number) => {
        const v = get<string>(key);
        return v !== undefined && v in map ? map[v as keyof M] : def;
    };
    const solver = get<string>('analyzer.solver');
    return {
        solver: typeof solver === 'string' && solver.trim() ? solver.trim() : DEFAULT_OPTIONS.solver,
        symmetry: num('analyzer.symmetry', DEFAULT_OPTIONS.symmetry, 0, 1000),
        skolemDepth: num('analyzer.skolemDepth', DEFAULT_OPTIONS.skolemDepth, 0, 4),
        unrolls: num('analyzer.recursionDepth', DEFAULT_OPTIONS.unrolls, -1, 3),
        noOverflow: bool('analyzer.preventOverflows', DEFAULT_OPTIONS.noOverflow),
        inferPartialInstance: bool('analyzer.inferPartialInstance', DEFAULT_OPTIONS.inferPartialInstance),
        coreMinimization: choice('analyzer.coreMinimization', COMPLEXITY, DEFAULT_OPTIONS.coreMinimization),
        coreGranularity: num('analyzer.coreGranularity', DEFAULT_OPTIONS.coreGranularity, 0, 3),
        decompose: choice('analyzer.decomposeStrategy', DECOMPOSE, DEFAULT_OPTIONS.decompose),
        decomposeThreads: num('analyzer.decomposeThreads', DEFAULT_OPTIONS.decomposeThreads, 1, 64),
        allowWarnings: bool('analyzer.allowWarnings', DEFAULT_OPTIONS.allowWarnings),
        implicitThis: bool('analyzer.implicitThis', DEFAULT_OPTIONS.implicitThis),
        recordKodkod: bool('analyzer.recordKodkod', DEFAULT_OPTIONS.recordKodkod)
    };
}

/** One line summarizing the options, for the run log. */
export function describeOptions(o: AnalyzerOptions): string {
    const parts = [`solver=${o.solver}`, `symmetry=${o.symmetry}`, `skolemDepth=${o.skolemDepth}`];
    if (o.unrolls >= 0) parts.push(`recursionDepth=${o.unrolls}`);
    if (o.noOverflow) parts.push('preventOverflows');
    if (o.decompose !== 0) parts.push(`decompose=${Object.keys(DECOMPOSE)[o.decompose]}`);
    return parts.join(' ');
}

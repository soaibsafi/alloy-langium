/**
 * The Alloy Analyzer webview: the results of executed commands (the
 * Analyzer's message pane) and the visualizer for an instance chosen there:
 * graph (the ported alloy4viz), tree, table and text views, the "new
 * solution" buttons, and the evaluator.
 */
import React, { useEffect, useMemo, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { AlloyVisualizer, InstanceTree, normalizeState, readAlloyTrace } from './viz/index';
import { readXmlStates } from './viz/core/reader';
import { evaluate, getPref, handleHostMessage, post, setPref } from './host';
import type { EnumerateMode, RunRecord, SolutionPayload, ToWebview } from './protocol';
import { ResultsView } from './ResultsView';
import { solutionXmlToResponse } from './xml';
import { TableView } from './TableView';
import './app.css';

type View = 'graph' | 'tree' | 'table' | 'text';

const MODE_LABELS: Record<EnumerateMode, string> = { next: 'Next', config: 'New Config', trace: 'New Trace', init: 'New Init', fork: 'New Fork' };

interface EvalLine {
    expr: string
    value?: string
    error?: string
    state: number
}

const App: React.FC = () => {
    const [solution, setSolution] = useState<SolutionPayload | null>(null);
    const [runs, setRuns] = useState<RunRecord[]>([]);
    const [mode, setMode] = useState<'results' | 'instance'>('results');
    const [busy, setBusy] = useState<string | null>(null);
    /** Modes that found no more instances for the current solution. */
    const [exhausted, setExhausted] = useState<ReadonlySet<EnumerateMode>>(new Set());
    const [view, setView] = useState<View>(() => getPref<View>('view', 'graph'));
    const [position, setPosition] = useState(0);
    const [showEval, setShowEval] = useState(() => getPref('evaluator', false));
    const seenEntries = useRef(new Set<number>());

    useEffect(() => {
        const listener = (event: MessageEvent<ToWebview>) => {
            const m = event.data;
            if (handleHostMessage(m)) return;
            switch (m.type) {
                case 'runs':
                    setRuns(m.runs);
                    break;
                case 'showResults':
                    setMode('results');
                    break;
                case 'solution': {
                    // Like the Analyzer, a new fork stays at the current state; anything else starts at state 0.
                    const isNewFork = m.solution.enumeratedBy === 'fork' && !seenEntries.current.has(m.solution.entryId);
                    seenEntries.current.add(m.solution.entryId);
                    setSolution(m.solution);
                    setMode('instance');
                    setExhausted(new Set());
                    if (!isNewFork) setPosition(0);
                    break;
                }
                case 'busy':
                    setBusy(m.busy ? (m.label ?? 'Working…') : null);
                    break;
                case 'exhausted':
                    // Alloy caches the result of "next" and "new config": once that is exhausted,
                    // every mode is. Other modes only exhaust themselves.
                    setExhausted((prev) => m.mode === 'next' || m.mode === 'config'
                        ? new Set<EnumerateMode>(['next', 'config', 'trace', 'init', 'fork'])
                        : new Set([...prev, m.mode]));
                    break;
            }
        };
        window.addEventListener('message', listener);
        post({ type: 'ready' });
        return () => window.removeEventListener('message', listener);
    }, []);

    const parsed = useMemo(() => {
        if (!solution?.xml) return null;
        try {
            const response = solutionXmlToResponse(solution.xml);
            return { response, trace: readAlloyTrace(response), error: null as string | null };
        } catch (e) {
            return { response: null, trace: null, error: e instanceof Error ? e.message : String(e) };
        }
    }, [solution]);

    const changeView = (v: View) => {
        setView(v);
        setPref('view', v);
    };

    if (mode === 'results' || !solution) {
        const running = runs.some((r) => r.status === 'running');
        return (
            <div className='alloy-app'>
                <div className='alloy-header'>
                    <div className='alloy-title'><b>Results</b></div>
                    <div className='alloy-actions'>
                        {solution && (
                            <button onClick={() => setMode('instance')} title={`Back to ${solution.commandText}`}>
                                {solution.isCheck ? 'Counterexample' : 'Instance'} ›
                            </button>
                        )}
                        <button disabled={runs.length === 0 || running} onClick={() => post({ type: 'clearResults' })} title='Clear the results'>
                            Clear
                        </button>
                    </div>
                </div>
                <div className='alloy-body'>
                    <ResultsView runs={runs} shownEntryId={solution?.entryId} />
                </div>
            </div>
        );
    }

    const trace = parsed?.trace ?? null;
    const isTemporal = !!trace?.isTemporal;
    const state = trace ? normalizeState(position, trace.traceLength, trace.loopState) : 0;
    const canEnumerate = solution.current && solution.incremental && !busy;
    const disabledReason = !solution.current
        ? 'Only the most recent solution can be enumerated. Execute the command again.'
        : !solution.incremental
            ? 'The selected solver cannot enumerate solutions.'
            : busy ? 'The analyzer is busy.' : undefined;

    const enumerate = (mode: EnumerateMode) => post({ type: 'enumerate', mode, state });

    // The Analyzer's rules: no new configuration without static relations, and no new trace
    // after a fork or new initial state (it would not be guaranteed to be different).
    const afterFork = solution.enumeratedBy === 'fork' || solution.enumeratedBy === 'init';
    const modeBlocked = (mode: EnumerateMode): string | undefined => {
        if (exhausted.has(mode)) return 'There are no more satisfying instances.';
        if (mode === 'config' && !solution.hasConfigs) return 'The model has no static relations, so there is no other configuration.';
        if (mode === 'trace' && afterFork) return 'After New Fork or New Init, a new trace is not guaranteed to be different. Use New Config, or execute the command again.';
        return undefined;
    };

    const enumButton = (mode: EnumerateMode, label: string, title: string) => {
        const blocked = disabledReason ?? modeBlocked(mode);
        return (
            <button disabled={!canEnumerate || !!blocked} title={blocked ?? title} onClick={() => enumerate(mode)}>
                {label}
            </button>
        );
    };

    return (
        <div className='alloy-app'>
            <div className='alloy-header'>
                <button className='alloy-back' onClick={() => setMode('results')} title='Back to the results'>‹ Results</button>
                <div className='alloy-title' title={solution.commandText}>
                    <span className={solution.isCheck ? 'alloy-badge check' : 'alloy-badge run'}>{solution.isCheck ? 'Counterexample' : 'Instance'}</span>
                    <a href='#' onClick={(e) => { e.preventDefault(); post({ type: 'showSource' }); }} title={`Open ${solution.fileName}`}>
                        {solution.commandText}
                    </a>
                    {solution.instanceNumber > 1 && <span className='alloy-muted'> · solution {solution.instanceNumber}</span>}
                    {isTemporal && trace && <span className='alloy-muted'> · state {state} · trace of {trace.traceLength} state{trace.traceLength === 1 ? '' : 's'}, looping back to state {trace.loopState}</span>}
                </div>
                <div className='alloy-tabs' role='tablist'>
                    {(['graph', 'tree', 'table', 'text'] as View[]).map((v) => (
                        <button key={v} role='tab' aria-selected={view === v} className={view === v ? 'active' : ''} onClick={() => changeView(v)}>
                            {{ graph: 'Graph', tree: 'Tree', table: 'Table', text: 'Text' }[v]}
                        </button>
                    ))}
                </div>
                <div className='alloy-actions'>
                    {isTemporal ? (
                        <>
                            {enumButton('config', 'New Config', 'Show a new configuration (the static relations change)')}
                            {enumButton('trace', 'New Trace', 'Show a new trace with the same configuration')}
                            {enumButton('init', 'New Init', 'Show a trace with a new initial state')}
                            {enumButton('fork', 'New Fork', `Show a trace that branches off after state ${state}`)}
                        </>
                    ) : (
                        enumButton('next', 'Next', 'Show a new solution')
                    )}
                    <button
                        className={showEval ? 'active' : ''}
                        onClick={() => { setShowEval(!showEval); setPref('evaluator', !showEval); }}
                        title='Evaluate Alloy expressions in this instance'
                    >
                        Evaluator
                    </button>
                </div>
            </div>
            {!solution.current && (
                <div className='alloy-banner'>This is an earlier result. New solutions and the evaluator need the most recent one: execute the command again.</div>
            )}
            {exhausted.size > 0 && (
                <div className='alloy-banner'>
                    There are no more satisfying instances{exhausted.size < 5 ? ` for ${[...exhausted].map((m) => MODE_LABELS[m]).join(', ')}` : ''}.
                    Note: due to symmetry breaking and other optimizations, some equivalent solutions may have been omitted.
                </div>
            )}
            <div className='alloy-body'>
                {parsed?.error ? (
                    <div className='alloy-empty'>Cannot read this instance: {parsed.error}</div>
                ) : (
                    <>
                        {view === 'graph' && parsed?.response && (
                            <AlloyVisualizer response={parsed.response} height='100%' position={position} onPositionChange={setPosition} />
                        )}
                        {view === 'tree' && parsed?.response && <InstanceTree response={parsed.response} state={state} height='100%' />}
                        {view === 'table' && parsed?.response && <TableView states={readXmlStates(parsed.response)} state={state} />}
                        {view === 'text' && <pre className='alloy-text'>{solution.text}</pre>}
                    </>
                )}
                {busy && <div className='alloy-busy'><span className='alloy-spinner' /> {busy}</div>}
            </div>
            {showEval && <Evaluator enabled={solution.current && !busy} state={state} isTemporal={isTemporal} resetKey={solution.entryId} />}
        </div>
    );
};

const Evaluator: React.FC<{ enabled: boolean, state: number, isTemporal: boolean, resetKey: number }> = ({ enabled, state, isTemporal, resetKey }) => {
    const [lines, setLines] = useState<EvalLine[]>([]);
    const [input, setInput] = useState('');
    const [history, setHistory] = useState<string[]>([]);
    const [historyIndex, setHistoryIndex] = useState(-1);
    const [pending, setPending] = useState(false);
    const logRef = useRef<HTMLDivElement>(null);

    useEffect(() => setLines([]), [resetKey]);
    useEffect(() => {
        logRef.current?.scrollTo({ top: logRef.current.scrollHeight });
    }, [lines]);

    const run = async () => {
        const expr = input.trim();
        if (!expr || pending) return;
        setPending(true);
        setHistory((h) => [...h.filter((x) => x !== expr), expr]);
        setHistoryIndex(-1);
        setInput('');
        const reply = await evaluate(expr, state);
        setLines((l) => [...l, { expr, state, ...reply }]);
        setPending(false);
    };

    const onKey = (e: React.KeyboardEvent<HTMLInputElement>) => {
        if (e.key === 'Enter') void run();
        else if (e.key === 'ArrowUp' && history.length) {
            const i = historyIndex < 0 ? history.length - 1 : Math.max(0, historyIndex - 1);
            setHistoryIndex(i);
            setInput(history[i]);
            e.preventDefault();
        } else if (e.key === 'ArrowDown' && historyIndex >= 0) {
            const i = historyIndex + 1;
            setHistoryIndex(i >= history.length ? -1 : i);
            setInput(i >= history.length ? '' : history[i]);
            e.preventDefault();
        }
    };

    return (
        <div className='alloy-eval'>
            <div className='alloy-eval-log' ref={logRef}>
                {lines.length === 0 && <div className='alloy-muted'>Type an expression or formula, e.g. <code>univ</code>, <code>#Node</code>, <code>some x: Node | x in x.^next</code>. Atoms like <code>Node$0</code> can be named directly.</div>}
                {lines.map((l, i) => (
                    <div key={i} className='alloy-eval-line'>
                        <div className='alloy-eval-expr'>{isTemporal ? `[state ${l.state}] ` : ''}{l.expr}</div>
                        {l.error ? <div className='alloy-eval-error'>{l.error}</div> : <div className='alloy-eval-value'>{l.value}</div>}
                    </div>
                ))}
            </div>
            <input
                className='alloy-eval-input'
                value={input}
                disabled={!enabled}
                placeholder={enabled ? `Evaluate${isTemporal ? ` in state ${state}` : ''}… (Enter to run, ↑/↓ for history)` : 'Evaluator unavailable for this result'}
                onChange={(e) => setInput(e.target.value)}
                onKeyDown={onKey}
                spellCheck={false}
            />
        </div>
    );
};

createRoot(document.getElementById('root')!).render(<App />);

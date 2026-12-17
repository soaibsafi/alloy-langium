/**
 * The Alloy Analyzer webview: the visualizer for the instance a command
 * found: graph (the ported alloy4viz), tree, table and text views, the
 * "new solution" buttons, and the evaluator. The results of executed
 * commands are in the output channel.
 */
import React, { useEffect, useMemo, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { AlloyVisualizer, InstanceTree, normalizeState, readAlloyTrace } from './viz/index';
import { readXmlStates } from './viz/core/reader';
import { evaluate, getPref, handleHostMessage, post, saveText, setPref } from './host';
import type { EnumerateMode, SolutionPayload, ToWebview } from './protocol';
import TraceTimeline from './viz/components/TraceTimeline';
import { tupleRows } from './evalFormat';
import { solutionXmlToResponse } from './xml';
import { TableView } from './TableView';
import './app.css';

type View = 'graph' | 'tree' | 'table' | 'text';

const PANES_KEY = 'alloy-viz-trace-panes';

const MODE_LABELS: Record<EnumerateMode, string> = { next: 'Next', config: 'New Config', trace: 'New Trace', init: 'New Init', fork: 'New Fork' };

interface EvalLine {
    expr: string
    value?: string
    error?: string
    state: number
}

const App: React.FC = () => {
    const [solution, setSolution] = useState<SolutionPayload | null>(null);
    const [busy, setBusy] = useState<string | null>(null);
    /** Modes that found no more instances for the current solution. */
    const [exhausted, setExhausted] = useState<ReadonlySet<EnumerateMode>>(new Set());
    const [view, setView] = useState<View>(() => getPref<View>('view', 'graph'));
    const [position, setPosition] = useState(0);
    const [showEval, setShowEval] = useState(() => getPref('evaluator', false));
    // One or two states side by side; shared with the graph view's own toggle.
    const readPanes = () => (getPref<number>(PANES_KEY, 2) === 1 ? 1 : 2);
    const [panes, setPanes] = useState(readPanes);
    useEffect(() => setPanes(readPanes()), [view]);
    const seenEntries = useRef(new Set<number>());
    /** The exhausted modes of each solution, kept when Previous/Next go back to one. */
    const exhaustedByEntry = useRef(new Map<number, ReadonlySet<EnumerateMode>>());
    const shownEntry = useRef<number | undefined>(undefined);
    /** Runs a visualizer shortcut (Ctrl+N, Ctrl+T, ...) if its button is enabled; set on each render. */
    const shortcut = useRef<(mode: EnumerateMode) => void>(() => undefined);

    useEffect(() => {
        const listener = (event: MessageEvent<ToWebview>) => {
            const m = event.data;
            if (handleHostMessage(m)) return;
            switch (m.type) {
                case 'solution': {
                    // Like the Analyzer, a new fork stays at the current state; anything else starts at state 0.
                    // The shown solution sent again (it is no longer current) keeps its state too.
                    const keepState = m.solution.entryId === shownEntry.current
                        || (m.solution.enumeratedBy === 'fork' && !seenEntries.current.has(m.solution.entryId));
                    seenEntries.current.add(m.solution.entryId);
                    shownEntry.current = m.solution.entryId;
                    setSolution(m.solution);
                    setExhausted(exhaustedByEntry.current.get(m.solution.entryId) ?? new Set());
                    if (!keepState) setPosition(0);
                    break;
                }
                case 'busy':
                    setBusy(m.busy ? (m.label ?? 'Working…') : null);
                    break;
                case 'shortcut':
                    shortcut.current(m.mode);
                    break;
                case 'exhausted':
                    // Alloy caches the result of "next" and "new config": once that is exhausted,
                    // every mode is. Other modes only exhaust themselves.
                    setExhausted((prev) => {
                        const next = m.mode === 'next' || m.mode === 'config'
                            ? new Set<EnumerateMode>(['next', 'config', 'trace', 'init', 'fork'])
                            : new Set([...prev, m.mode]);
                        if (shownEntry.current !== undefined) exhaustedByEntry.current.set(shownEntry.current, next);
                        return next;
                    });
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
            const trace = readAlloyTrace(response);
            // The table view reads the XML states; the metamodel has none.
            const xmlStates = solution.isMetamodel ? [] : readXmlStates(response);
            return { response, trace, xmlStates, error: null as string | null };
        } catch (e) {
            return { response: null, trace: null, xmlStates: [], error: e instanceof Error ? e.message : String(e) };
        }
    }, [solution]);

    // ← and → step through the states of a trace in every view, as in the Analyzer.
    const temporalShown = !!parsed?.trace?.isTemporal;
    useEffect(() => {
        if (!temporalShown) return;
        const onKey = (e: KeyboardEvent) => {
            const target = e.target as HTMLElement | null;
            if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.tagName === 'SELECT' || target.isContentEditable)) return;
            if (e.altKey || e.ctrlKey || e.metaKey) return;
            if (e.key === 'ArrowLeft') setPosition((p) => Math.max(0, p - 1));
            else if (e.key === 'ArrowRight') setPosition((p) => p + 1);
            else return;
            e.preventDefault();
        };
        window.addEventListener('keydown', onKey);
        return () => window.removeEventListener('keydown', onKey);
    }, [temporalShown]);

    const changeView = (v: View) => {
        setView(v);
        setPref('view', v);
    };

    if (!solution) {
        return (
            <div className='alloy-app'>
                <div className='alloy-empty'>
                    No instance yet. Execute a run or check command; the results are in the <a href='#' onClick={(e) => { e.preventDefault(); post({ type: 'showOutput' }); }}>Output</a> panel.
                </div>
            </div>
        );
    }

    const trace = parsed?.trace ?? null;
    const isTemporal = !!trace?.isTemporal;
    const isMeta = !!solution.isMetamodel;
    const shownView: View = isMeta ? 'graph' : view;
    const state = trace ? normalizeState(position, trace.traceLength, trace.loopState) : 0;
    const shownStates = trace && isTemporal && panes === 2
        ? [state, normalizeState(position + 1, trace.traceLength, trace.loopState)]
        : [state];
    const canEnumerate = solution.current && solution.incremental && !busy;
    const { previousEntryId, nextEntryId } = solution;
    const disabledReason = !solution.current
        ? nextEntryId !== undefined
            ? 'Only the most recent solution can be enumerated. Use Next to go to it.'
            : 'Only the most recent solution can be enumerated. Execute the command again.'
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

    // Solutions already found are shown again without the solver: Previous goes back
    // to the one this was found from, Next forward to the one found from this.
    const showEntry = (entryId: number) => post({ type: 'showInstance', entryId });

    // Alloy's shortcuts: Ctrl+N for a static instance; Ctrl+(Shift+)C, T, I, F for a trace.
    shortcut.current = (m: EnumerateMode) => {
        if (isMeta || (m === 'next') === isTemporal) return;
        if (m === 'next' && nextEntryId !== undefined) {
            if (!busy) showEntry(nextEntryId);
        } else if (canEnumerate && !disabledReason && !modeBlocked(m)) enumerate(m);
    };

    const historyButton = (label: string, entryId: number | undefined, title: string, none: string) => (
        <button disabled={entryId === undefined || !!busy} title={busy ? 'The analyzer is busy.' : entryId === undefined ? none : title} onClick={() => entryId !== undefined && showEntry(entryId)}>
            {label}
        </button>
    );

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
                <div className='alloy-title' title={solution.commandText}>
                    <span className={solution.isCheck ? 'alloy-badge check' : 'alloy-badge run'}>{isMeta ? 'Metamodel' : solution.isCheck ? 'Counterexample' : 'Instance'}</span>
                    <a href='#' onClick={(e) => { e.preventDefault(); post({ type: 'showSource' }); }} title={`Open ${solution.fileName}`}>
                        {solution.commandText}
                    </a>
                    {solution.instanceNumber > 1 && <span className='alloy-muted'> · solution {solution.instanceNumber}</span>}
                    {isTemporal && trace && <span className='alloy-muted'> · state {state} · trace of {trace.traceLength} state{trace.traceLength === 1 ? '' : 's'}, looping back to state {trace.loopState}</span>}
                </div>
                {!isMeta && <div className='alloy-tabs' role='tablist'>
                    {(['graph', 'tree', 'table', 'text'] as View[]).map((v) => (
                        <button key={v} role='tab' aria-selected={view === v} className={view === v ? 'active' : ''} onClick={() => changeView(v)}>
                            {{ graph: 'Graph', tree: 'Tree', table: 'Table', text: 'Text' }[v]}
                        </button>
                    ))}
                </div>}
                {!isMeta && <div className='alloy-actions'>
                    {historyButton('Previous', previousEntryId, 'Show the previous solution again', 'This is the first solution of the command.')}
                    {isTemporal ? (
                        <>
                            {historyButton('Next', nextEntryId, 'Show the next solution again', 'This is the most recent solution: use New Config, New Trace, New Init or New Fork for another.')}
                            {enumButton('config', 'New Config', 'Show a new configuration (the static relations change)')}
                            {enumButton('trace', 'New Trace', 'Show a new trace with the same configuration')}
                            {enumButton('init', 'New Init', 'Show a trace with a new initial state')}
                            {enumButton('fork', 'New Fork', `Show a trace that branches off after state ${state}`)}
                        </>
                    ) : nextEntryId !== undefined ? (
                        historyButton('Next', nextEntryId, 'Show the next solution again', '')
                    ) : (
                        enumButton('next', 'Next', 'Show a new solution')
                    )}
                    <button
                        onClick={() => void saveText(`${solution.commandLabel || 'instance'}${solution.instanceNumber > 1 ? `-${solution.instanceNumber}` : ''}.xml`, solution.xml)}
                        title='Save this instance as Alloy XML (the Alloy Analyzer can open it)'
                    >
                        Save XML…
                    </button>
                    <button
                        className={showEval ? 'active' : ''}
                        onClick={() => { setShowEval(!showEval); setPref('evaluator', !showEval); }}
                        title='Evaluate Alloy expressions in this instance'
                    >
                        Evaluator
                    </button>
                    <button disabled={!!busy} onClick={() => post({ type: 'showMetamodel' })} title={busy ? 'The analyzer is busy.' : "Show the model's sigs and fields (the metamodel)"}>
                        Metamodel
                    </button>
                </div>}
                {isMeta && solution.instanceEntryId !== undefined && <div className='alloy-actions'>
                    <button onClick={() => showEntry(solution.instanceEntryId!)} title='Back to the instance shown before the metamodel'>
                        ‹ {solution.instanceIsCheck ? 'Counterexample' : 'Instance'}
                    </button>
                </div>}
            </div>
            {!solution.current && !isMeta && (
                <div className='alloy-banner'>
                    {nextEntryId !== undefined
                        ? 'This is an earlier solution. New solutions and the evaluator need the most recent one: use Next to go to it.'
                        : 'This is an earlier result. New solutions and the evaluator need the most recent one: execute the command again.'}
                </div>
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
                        {shownView === 'graph' && parsed?.response && (
                            <AlloyVisualizer response={parsed.response} height='100%' position={position} onPositionChange={setPosition} />
                        )}
                        {shownView !== 'graph' && isTemporal && trace && (
                            <div className='alloy-statenav'>
                                <button onClick={() => setPosition(Math.max(0, position - 1))} disabled={position === 0} title='Previous state (←)'>
                                    {position > 0 ? '←' : '⇤'}
                                </button>
                                <button onClick={() => setPosition(position + 1)} title='Next state (→)'>→</button>
                                {shownView !== 'tree' && (
                                    <button
                                        onClick={() => { const next = panes === 1 ? 2 : 1; setPanes(next); setPref(PANES_KEY, next); }}
                                        title={panes === 1 ? 'Show the next state side by side' : 'Show only the current state'}
                                    >
                                        {panes === 1 ? '◫ 2 states' : '▢ 1 state'}
                                    </button>
                                )}
                                <TraceTimeline position={position} panes={shownView === 'tree' ? 1 : panes} traceLength={trace.traceLength} loopState={trace.loopState} onSelect={setPosition} />
                            </div>
                        )}
                        <div className={shownView !== 'graph' && isTemporal ? 'alloy-view with-nav' : 'alloy-view'}>
                            {shownView === 'tree' && parsed?.response && <InstanceTree response={parsed.response} state={state} height='100%' />}
                            {(shownView === 'table' || shownView === 'text') && (
                                <div className='alloy-panes'>
                                    {shownStates.map((s, i) => (
                                        <div key={i} className='alloy-pane'>
                                            {isTemporal && <div className='alloy-pane-caption'>State {s}</div>}
                                            {shownView === 'text'
                                                ? <pre className='alloy-text'>{solution.texts[s] ?? ''}</pre>
                                                : solution.tables[s]
                                                    ? <pre className='alloy-text alloy-format'>{solution.tables[s]}</pre>
                                                    : <TableView states={parsed?.xmlStates ?? []} state={s} />}
                                        </div>
                                    ))}
                                </div>
                            )}
                        </div>
                    </>
                )}
                {busy && <div className='alloy-busy'><span className='alloy-spinner' /> {busy}</div>}
            </div>
            {showEval && !isMeta && <Evaluator enabled={solution.current && !busy} state={state} isTemporal={isTemporal} resetKey={solution.entryId} />}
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
                        {l.error ? <div className='alloy-eval-error'>{l.error}</div> : <EvalValue value={l.value ?? ''} />}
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

const EvalValue: React.FC<{ value: string }> = ({ value }) => {
    const rows = tupleRows(value);
    if (!rows) return <div className='alloy-eval-value'>{value}</div>;
    if (rows.length === 0) return <div className='alloy-eval-value alloy-muted'>{'{}'} (empty)</div>;
    return (
        <table className='alloy-table alloy-eval-table'>
            <tbody>
                {rows.map((r, i) => <tr key={i}>{r.map((a, k) => <td key={k}>{a}</td>)}</tr>)}
            </tbody>
        </table>
    );
};

createRoot(document.getElementById('root')!).render(<App />);

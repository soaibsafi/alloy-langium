/**
 * The Alloy Analyzer's message pane: for each executed command, "Executing",
 * the solver's statistics and the outcome, with the same links as the
 * Analyzer (Instance/Counterexample, Predicate/Assertion, Core, warnings).
 */
import React, { useEffect, useRef } from 'react';
import { post } from './host';
import type { RunRecord, SourcePos } from './protocol';

interface ResultsViewProps {
    runs: RunRecord[]
    /** The result currently shown in the visualizer, to mark its link. */
    shownEntryId?: number
}

const Link: React.FC<{ onClick: () => void, title?: string, children: React.ReactNode, active?: boolean }> = ({ onClick, title, children, active }) => (
    <a href='#' className={active ? 'alloy-link active' : 'alloy-link'} title={title} onClick={(e) => { e.preventDefault(); onClick(); }}>
        {children}
    </a>
);

const goto = (pos: SourcePos) => post({ type: 'goto', pos });

function expectation(expects: number | undefined, sat: boolean): string {
    if (expects === undefined || expects < 0) return '';
    return (expects === 1) === sat ? ', as expected' : ', contrary to expectation';
}

const Outcome: React.FC<{ run: RunRecord, shownEntryId?: number, compact?: boolean }> = ({ run, shownEntryId, compact }) => {
    const sat = run.status === 'sat';
    const what = run.isCheck ? 'Assertion' : 'Predicate';
    const formula = run.commandPos ? (
        <Link onClick={() => goto(run.commandPos!)} title={`Go to ${run.label ?? 'the command'}`}>{what}</Link>
    ) : what;
    const expected = expectation(run.expects, sat);
    const time = run.durationMs !== undefined ? ` ${run.durationMs}ms.` : '';
    if (sat) {
        return (
            <div className={expected.includes('contrary') ? 'alloy-outcome contrary' : 'alloy-outcome'}>
                <Link onClick={() => post({ type: 'showInstance', entryId: run.entryId! })} active={run.entryId === shownEntryId} title='Show it in the visualizer'>
                    {run.isCheck ? 'Counterexample' : 'Instance'}
                </Link>
                {' found. '}{formula}{run.isCheck ? ' is invalid' : ' is consistent'}{expected}.{time}
            </div>
        );
    }
    return (
        <>
            <div className={expected.includes('contrary') ? 'alloy-outcome contrary' : 'alloy-outcome'}>
                {run.isCheck ? 'No counterexample found. ' : 'No instance found. '}{formula}
                {run.isCheck ? ' may be valid' : ' may be inconsistent'}{expected}.{time}
            </div>
            {compact ? null : run.coreSize ? (
                <div className='alloy-outcome'>
                    <Link onClick={() => post({ type: 'showCore', entryId: run.entryId! })} title='Highlight the unsat core in the editor'>Core</Link>
                    {run.coreBefore !== undefined
                        ? ` reduced from ${run.coreBefore} to ${run.coreSize} top-level formula${run.coreSize === 1 ? '' : 's'}.`
                        : ` contains ${run.coreSize} top-level formula${run.coreSize === 1 ? '' : 's'}.`}
                </div>
            ) : run.noCoreReason ? (
                <div className='alloy-muted alloy-note'>{run.noCoreReason}</div>
            ) : null}
        </>
    );
};

const Warnings: React.FC<{ run: RunRecord }> = ({ run }) => (
    <>
        {run.warnings!.map((w, i) => (
            <div key={i} className='alloy-warning'>
                {w.pos ? <Link onClick={() => goto(w.pos!)} title={`Line ${w.pos.line}, column ${w.pos.col}`}>Warning #{i + 1}</Link> : `Warning #${i + 1}`}
                <div className='alloy-indented'>{w.message}</div>
            </div>
        ))}
    </>
);

const Run: React.FC<{ run: RunRecord, shownEntryId?: number }> = ({ run, shownEntryId }) => (
    <div className='alloy-run'>
        <div className='alloy-executing'>Executing "{run.commandText}"</div>
        {run.lines.map((l, i) => <div key={i} className='alloy-progress'>{l}</div>)}
        {run.status === 'running' && (
            <div className='alloy-outcome'>
                <span className='alloy-spinner' /> Solving… <Link onClick={() => post({ type: 'stop' })}>Stop</Link>
            </div>
        )}
        {(run.status === 'sat' || run.status === 'unsat') && <Outcome run={run} shownEntryId={shownEntryId} />}
        {run.status === 'transformed' && run.outputPath && (
            <div className='alloy-outcome'>
                {'File written to '}
                <Link onClick={() => post({ type: 'openFile', path: run.outputPath! })} title='Open the file'>{run.outputPath}</Link>
                {run.durationMs !== undefined ? `. ${run.durationMs}ms.` : '.'}
            </div>
        )}
        {run.status === 'metamodel' && (
            <div className='alloy-outcome'>
                <Link onClick={() => post({ type: 'showInstance', entryId: run.entryId! })} active={run.entryId === shownEntryId} title='Show the metamodel'>Metamodel</Link>
                {' successfully generated.'}
            </div>
        )}
        {run.status === 'stopped' && <div className='alloy-outcome alloy-muted'>Stopped.</div>}
        {run.status === 'error' && run.error && (
            <div className='alloy-error'>
                {run.error.pos ? (
                    <Link onClick={() => goto(run.error!.pos!)}>{errorTitle(run.error.kind)} at line {run.error.pos.line} column {run.error.pos.col}</Link>
                ) : errorTitle(run.error.kind)}
                <div className='alloy-indented'>{run.error.message}</div>
            </div>
        )}
        {run.warnings && run.warnings.length > 0 && <Warnings run={run} />}
        {run.status === 'warnings' && (
            <div className='alloy-outcome'>
                {`There ${run.warnings!.length === 1 ? 'was 1 warning' : `were ${run.warnings!.length} warnings`}, so the command was not executed. `}
                <Link onClick={() => post({ type: 'openSetting', id: 'alloy.analyzer.allowWarnings' })}>Allow warnings…</Link>
            </div>
        )}
    </div>
);

function errorTitle(kind: string): string {
    switch (kind) {
        case 'syntax': return 'Syntax error';
        case 'type': return 'Type error';
        case 'bridge': return 'The analyzer stopped';
        case 'memory': return 'Fatal error';
        default: return 'Error';
    }
}

/** "N commands were executed. The results are:" after an Execute All. */
const Summary: React.FC<{ runs: RunRecord[], shownEntryId?: number }> = ({ runs, shownEntryId }) => (
    <div className='alloy-run'>
        <div className='alloy-executing'>{runs.length} commands were executed. The results are:</div>
        {runs.map((r, i) => (
            <div key={r.id} className='alloy-summary-line'>
                <span className='alloy-muted'>#{i + 1}: </span>
                {r.status === 'sat' || r.status === 'unsat'
                    ? <Outcome run={r} shownEntryId={shownEntryId} compact />
                    : <span className='alloy-muted'>{{ error: 'error', transformed: 'file written', metamodel: 'metamodel', stopped: 'stopped', warnings: 'warnings', running: 'running' }[r.status]}</span>}
            </div>
        ))}
    </div>
);

export const ResultsView: React.FC<ResultsViewProps> = ({ runs, shownEntryId }) => {
    const ref = useRef<HTMLDivElement>(null);
    const stick = useRef(true);

    useEffect(() => {
        const el = ref.current;
        if (el && stick.current) el.scrollTop = el.scrollHeight;
    }, [runs]);

    if (runs.length === 0) {
        return (
            <div className='alloy-empty'>
                Execute a run or check command (the <b>Execute</b> code lens above it, or ▶ in the editor toolbar). The results appear here, as in the Alloy Analyzer.
            </div>
        );
    }

    const batches: RunRecord[][] = [];
    for (const r of runs) {
        const last = batches[batches.length - 1];
        if (last && last[0].batch === r.batch) last.push(r);
        else batches.push([r]);
    }

    return (
        <div
            className='alloy-results'
            ref={ref}
            onScroll={(e) => {
                const el = e.currentTarget;
                stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 40;
            }}
        >
            {batches.map((batch) => (
                <div key={batch[0].batch} className='alloy-batch'>
                    <div className='alloy-batch-header'>{batch[0].fileName} · {batch[0].startedAt}</div>
                    {batch.map((r) => <Run key={r.id} run={r} shownEntryId={shownEntryId} />)}
                    {batch.length > 1 && batch.every((r) => r.status !== 'running') && <Summary runs={batch} shownEntryId={shownEntryId} />}
                </div>
            ))}
        </div>
    );
};

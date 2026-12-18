/** Alloy's "Table" view: one table per sig, field and skolem of a state. */
import React, { useMemo } from 'react';
import type { XmlState } from './viz/core/reader';

interface TableViewProps {
    states: XmlState[]
    state: number
}

export const TableView: React.FC<TableViewProps> = ({ states, state }) => {
    const current = states[state];
    const sections = useMemo(() => {
        if (!current) return [];
        const sigLabel = new Map(current.sigs.map((s) => [s.id, s.label]));
        const name = (label: string) => label.replace(/^this\//, '');
        const sigs = current.sigs
            .filter((s) => !s.builtin && !s.isMeta)
            .map((s) => ({ title: name(s.label), header: [name(s.label)], rows: s.atoms.map((a) => [a]), note: s.isVar ? 'var' : undefined }));
        const rel = (r: XmlState['fields'][number], kind: string) => {
            const types = r.folds[0] ?? [];
            return {
                title: r.label,
                header: types.map((t) => name(sigLabel.get(t) ?? t)),
                rows: r.tuples,
                note: [kind === 'skolem' ? 'skolem' : '', r.flags.isVar ? 'var' : ''].filter(Boolean).join(', ') || undefined,
            };
        };
        return [...sigs, ...current.fields.map((f) => rel(f, 'field')), ...current.skolems.map((f) => rel(f, 'skolem'))];
    }, [current]);

    if (!current) return <div className='alloy-empty'>No instance.</div>;
    return (
        <div className='alloy-tables'>
            {sections.map((s, i) => (
                <table key={i} className='alloy-table'>
                    <caption>
                        {s.title}
                        {s.note && <span className='alloy-muted'> ({s.note})</span>}
                        <span className='alloy-muted'> · {s.rows.length}</span>
                    </caption>
                    <thead>
                        <tr>{s.header.map((h, k) => <th key={k}>{h}</th>)}</tr>
                    </thead>
                    <tbody>
                        {s.rows.length === 0 ? (
                            <tr><td colSpan={Math.max(1, s.header.length)} className='alloy-muted'>empty</td></tr>
                        ) : (
                            s.rows.map((row, r) => <tr key={r}>{row.map((cell, c) => <td key={c}>{cell}</td>)}</tr>)
                        )}
                    </tbody>
                </table>
            ))}
        </div>
    );
};

/** Formatting of evaluator results. */

/**
 * Splits an evaluator result such as {A$0->B$1, A$1->B$0} into rows, as Alloy's
 * console shows tuple sets as tables (TableView.isTable). Undefined if not a set.
 */
export function tupleRows(value: string): string[][] | undefined {
    const v = value.trim();
    if (!v.startsWith('{') || !v.endsWith('}')) return undefined;
    const body = v.slice(1, -1).trim();
    if (body === '') return [];
    const rows = body.split(/,\s*/).map((t) => t.split('->').map((a) => a.trim()));
    const arity = rows[0].length;
    return rows.every((r) => r.length === arity && r.every((a) => a !== '' && !/[{}\s]/.test(a))) ? rows : undefined;
}

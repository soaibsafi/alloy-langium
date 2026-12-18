import { describe, expect, it } from 'vitest';
import { tupleRows } from '../../src/webview/evalFormat';

describe('tupleRows (evaluator results as tables)', () => {
    it('splits tuple sets into rows and columns', () => {
        expect(tupleRows('{A$0->B$1, A$1->B$0}')).toEqual([['A$0', 'B$1'], ['A$1', 'B$0']]);
        expect(tupleRows('{Node$0, Node$2}')).toEqual([['Node$0'], ['Node$2']]);
        expect(tupleRows('{1, 3}')).toEqual([['1'], ['3']]);
        expect(tupleRows('{}')).toEqual([]);
    });

    it('leaves other values alone', () => {
        expect(tupleRows('true')).toBeUndefined();
        expect(tupleRows('7')).toBeUndefined();
        // Mixed arities are not a relation.
        expect(tupleRows('{A$0->B$1, A$1}')).toBeUndefined();
    });
});

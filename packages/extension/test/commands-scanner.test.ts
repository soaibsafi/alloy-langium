import { describe, expect, it } from 'vitest';
import { blankCommentsAndStrings, scanCommands } from '../src/extension/alloy/commands-scanner.js';

describe('scanCommands', () => {
    it('finds run and check commands in source order with Alloy indexes', () => {
        const text = [
            'sig A {}',
            'pred show {}',
            'run show for 3',
            'assert ok { no A }',
            'check ok for 2 expect 0',
            'run { some A } for 4'
        ].join('\n');
        expect(scanCommands(text).map(c => [c.index, c.kind, c.name, c.line, c.character])).toEqual([
            [0, 'run', 'show', 2, 0],
            [1, 'check', 'ok', 4, 0],
            [2, 'run', '', 5, 0]
        ]);
    });

    it('uses the label of a labelled command and starts the command at the label', () => {
        const [c] = scanCommands('sig A {}\n  myRun: run { some A } for 3');
        expect(c).toMatchObject({ kind: 'run', name: 'myRun', line: 1, character: 2, text: 'myRun: run { some A } for 3' });
    });

    it('ignores commands in comments and strings', () => {
        const text = [
            '// run commented',
            '-- check alsoCommented',
            '/* run block',
            '   check inside */',
            'run real'
        ].join('\n');
        expect(scanCommands(text).map(c => c.name)).toEqual(['real']);
    });

    it('ignores keywords inside blocks and names that merely contain run/check', () => {
        const text = 'pred running { }\nfun checker: set univ { none }\nfact { all x: univ | x = x }\nrun running for 2';
        expect(scanCommands(text).map(c => [c.name, c.line])).toEqual([['running', 3]]);
    });

    it('treats " after an identifier as part of the name, not a string', () => {
        // From examples/tutorial/farmer.als: primes written with " must not hide later commands.
        const text = [
            'pred crossRiver [from, from", to, to": set Object] {',
            '  from" = from - Farmer',
            '}',
            'run solvePuzzle for 8 State expect 1',
            'check BelowToo" for 3'
        ].join('\n');
        expect(scanCommands(text).map(c => [c.name, c.line])).toEqual([['solvePuzzle', 3], ['BelowToo"', 4]]);
        expect(blankCommentsAndStrings('x = "a (" + y"')).toBe(`x = ${' '.repeat(5)} + y"`);
    });

    it('handles "run for N" without a target and qualified names', () => {
        expect(scanCommands('run for 3\ncheck m/a for 2').map(c => c.name)).toEqual(['', 'm/a']);
    });

    it('keeps offsets when blanking comments', () => {
        const text = 'a // b\n"c" d';
        const blank = blankCommentsAndStrings(text);
        expect(blank.length).toBe(text.length);
        expect(blank).toBe('a     \n    d');
    });
});

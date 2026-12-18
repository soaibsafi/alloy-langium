import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import { DEFAULT_OPTIONS, describeOptions, readAnalyzerOptions } from '../src/extension/alloy/options.js';
import { javaCandidates, parseJavaVersion } from '../src/extension/alloy/runtime.js';

const settings = (values: Record<string, unknown>) => <T>(key: string) => values[key] as T | undefined;

describe('readAnalyzerOptions', () => {
    it('falls back to the Analyzer defaults', () => {
        expect(readAnalyzerOptions(settings({}))).toEqual(DEFAULT_OPTIONS);
    });

    it('maps settings to bridge options and clamps numbers', () => {
        const o = readAnalyzerOptions(settings({
            'analyzer.solver': ' minisat ',
            'analyzer.symmetry': 0,
            'analyzer.skolemDepth': 9,
            'analyzer.recursionDepth': 2,
            'analyzer.preventOverflows': false,
            'analyzer.coreMinimization': 'slow',
            'analyzer.decomposeStrategy': 'parallel',
            'analyzer.allowWarnings': true
        }));
        expect(o).toMatchObject({ solver: 'minisat', symmetry: 0, skolemDepth: 4, unrolls: 2, noOverflow: false, coreMinimization: 0, decompose: 2, allowWarnings: true });
        expect(describeOptions(o)).toBe('solver=minisat symmetry=0 skolemDepth=4 recursionDepth=2 decompose=parallel');
    });

    it('ignores invalid values', () => {
        const o = readAnalyzerOptions(settings({ 'analyzer.solver': '', 'analyzer.coreMinimization': 'bogus', 'analyzer.symmetry': 'x' }));
        expect(o.solver).toBe('sat4j');
        expect(o.coreMinimization).toBe(2);
        expect(o.symmetry).toBe(20);
    });
});

describe('java discovery', () => {
    it('parses java -version output of old and new JDKs', () => {
        expect(parseJavaVersion('openjdk version "17.0.2" 2022-01-18')).toBe(17);
        expect(parseJavaVersion('java version "1.8.0_292"')).toBe(8);
        expect(parseJavaVersion('openjdk version "21" 2023-09-19')).toBe(21);
        expect(parseJavaVersion('nothing useful')).toBeUndefined();
    });

    it('tries the setting (file or folder), then JAVA_HOME, then PATH', () => {
        expect(javaCandidates('/opt/jdk', { JAVA_HOME: '/usr/lib/jvm/17' }, 'linux')).toEqual([
            path.join('/opt/jdk', 'bin', 'java'),
            path.join('/usr/lib/jvm/17', 'bin', 'java'),
            'java'
        ]);
        expect(javaCandidates('C:/jdk/bin/java.exe', {}, 'win32')).toEqual(['C:/jdk/bin/java.exe', 'java.exe']);
    });
});

/**
 * Runs the real Java bridge against an Alloy jar. Skipped unless the bridge
 * has been built and an Alloy jar is found ($ALLOY_JAR or packages/lib/).
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Bridge, BridgeError, BridgeExitedError, type SolvedResult } from '../src/extension/alloy/bridge.js';
import { DEFAULT_OPTIONS } from '../src/extension/alloy/options.js';
import { scanCommands } from '../src/extension/alloy/commands-scanner.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const alloyJar = [process.env.ALLOY_JAR, path.resolve(root, '..', 'lib', 'org.alloytools.alloy.dist.jar')].find(p => p && fs.existsSync(p));
const bridgeJar = path.join(root, 'out', 'bridge', 'alloy-bridge.jar');
const model = path.join(root, 'test', 'fixtures', 'model.als');
const enabled = !!alloyJar && fs.existsSync(bridgeJar);

describe.skipIf(!enabled)('Alloy bridge', () => {
    let bridge: Bridge;
    const logs: string[] = [];

    beforeAll(() => {
        bridge = new Bridge(
            { java: process.env.JAVA_HOME ? path.join(process.env.JAVA_HOME, 'bin', 'java') : 'java', alloyJar: alloyJar!, bridgeJar, maxMemoryMb: 1024, stackKb: 8192 },
            text => logs.push(text),
            () => undefined,
            () => undefined
        );
    });

    afterAll(async () => {
        await bridge.shutdown();
    });

    const execute = async (index: number, text?: string) => {
        const files = text === undefined ? {} : { [model]: text };
        return bridge.execute({ file: model, files, index, options: DEFAULT_OPTIONS });
    };

    it('reports the Alloy version and solvers', async () => {
        const info = await bridge.info();
        expect(info.alloyVersion).toMatch(/^6\./);
        expect(info.solvers.find(s => s.id === 'sat4j')?.present).toBe(true);
    }, 60_000);

    it('lists commands in the same order and lines as the scanner', async () => {
        const { commands } = await bridge.commands(model, {}, DEFAULT_OPTIONS);
        const scanned = scanCommands(fs.readFileSync(model, 'utf8'));
        expect(commands.map(c => [c.label, c.check, c.pos!.line])).toEqual(scanned.map(c => [c.name, c.kind === 'check', c.line + 1]));
    }, 60_000);

    it('executes a run, enumerates, and evaluates', async () => {
        const first = await execute(0) as SolvedResult;
        expect(first).toMatchObject({ status: 'solved', satisfiable: true, incremental: true });
        expect(first.xml).toContain('<alloy');
        expect(logs.some(l => l.includes('Solver=sat4j'))).toBe(true);

        const value = await bridge.eval(first.solutionId, 'Node in Root.*edges', 0);
        expect(value.value).toBe('true');

        const next = await bridge.enumerate(first.solutionId, 'config');
        expect(next.status).toBe('solved');
        // Only the newest solution can be used.
        await expect(bridge.eval(first.solutionId, 'Node', 0)).rejects.toThrow(/no longer current/);
    }, 60_000);

    it('finds a counterexample for an invalid assertion and none for a valid one', async () => {
        const cex = await execute(1) as SolvedResult;
        expect(cex.command.check).toBe(true);
        expect(cex.satisfiable).toBe(true);
        const none = await execute(3) as SolvedResult;
        expect(none.satisfiable).toBe(false);
    }, 60_000);

    it('executes a temporal command and forks', async () => {
        const trace = await execute(2) as SolvedResult;
        expect(trace.satisfiable).toBe(true);
        expect(trace.traceLength).toBeGreaterThan(0);
        const fork = await bridge.enumerate(trace.solutionId, 'fork', 0);
        expect(['solved', 'exhausted']).toContain(fork.status);
    }, 60_000);

    it('reports the file written by transformer solvers instead of an unsatisfiable result', async () => {
        const tempDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'alloy-bridge-test-'));
        try {
            for (const [solver, index] of [['CNF', 0], ['electrod.elo', 2]] as const) {
                // Electrod cannot prevent integer overflows, so turn that off as a user would.
                const options = { ...DEFAULT_OPTIONS, solver, noOverflow: solver !== 'electrod.elo' };
                const result = await bridge.execute({ file: model, files: {}, index, options, tempDirectory });
                expect(result.status, solver).toBe('transformed');
                if (result.status === 'transformed') expect(fs.existsSync(result.output), result.output).toBe(true);
            }
        } finally {
            fs.rmSync(tempDirectory, { recursive: true, force: true });
        }
    }, 60_000);

    it('tells whether a trace has static parts (New Config)', async () => {
        const trace = await execute(2) as SolvedResult;
        expect(trace.hasConfigs).toBe(true);
    }, 60_000);

    it('evaluates only names of the current solution', async () => {
        const first = await execute(0) as SolvedResult;
        expect((await bridge.eval(first.solutionId, '   ', 0)).value).toBe('');
        const error = await bridge.eval(first.solutionId, 'Node$99', 0).catch(e => e);
        expect(error).toBeInstanceOf(BridgeError);
        expect(error.message).toMatch(/cannot be found/);
    }, 60_000);

    it('writes functions of imported modules into the visualizer XML', async () => {
        const file = path.join(root, 'test', 'fixtures', 'imports.als');
        const result = await bridge.execute({ file, files: {}, index: 0, options: DEFAULT_OPTIONS }) as SolvedResult;
        expect(result.satisfiable).toBe(true);
        // Parameterless functions become skolems; the imported module's needs getAllReachableUserDefinedFunc.
        expect(result.xml).toContain('label="$this/unlinked"');
        expect(result.xml).toContain('label="$helpers/linked"');
    }, 60_000);

    it('returns the text of each state of a trace', async () => {
        const trace = await execute(2) as SolvedResult;
        expect(trace.texts).toHaveLength(trace.traceLength!);
        expect(trace.texts![0]).toContain('this/Node');
        // Alloy's own tables (A4Solution.format), one per state.
        expect(trace.tables).toHaveLength(trace.traceLength!);
        expect(trace.tables![0]).toContain('this/Node');
    }, 60_000);

    it('formats the tables with the atom names of the instance, fields included', async () => {
        // With subsigs Kodkod's atoms (Person$0) differ from the instance's (Man$0):
        // the tables must use the latter, or every field cell comes out empty.
        const text = [
            'abstract sig Person { father: lone Man }',
            'sig Man extends Person { wife: lone Woman }',
            'sig Woman extends Person { husband: lone Man }',
            'fact { wife = ~husband }',
            'fact { no p: Person | p in p.^father }',
            'run { some father and some wife } for 3'
        ].join('\n');
        const result = await execute(0, text) as SolvedResult;
        expect(result.satisfiable).toBe(true);
        const table = result.tables![0];
        expect(table).not.toContain('Person$');
        const husband = /this\/Woman<:husband=\{(\w+\$\d+)->(\w+\$\d+)/.exec(result.texts![0])!;
        expect(table).toMatch(new RegExp(`│${husband[1].replace('$', '\\$')}\\s*│${husband[2].replace('$', '\\$')}\\s*│`));
    }, 60_000);

    it('writes the metamodel', async () => {
        const { xml } = await bridge.metamodel(model, {}, DEFAULT_OPTIONS);
        expect(xml).toContain('metamodel="yes"');
        expect(xml).toContain('label="this/Node"');
    }, 60_000);

    it("runs Alloy's default command for a model without commands", async () => {
        const file = path.join(root, 'test', 'fixtures', 'nocommands.als');
        expect(scanCommands(fs.readFileSync(file, 'utf8'))).toEqual([]);
        // Line 0 matches no command, so the bridge falls back to index 0: the default command.
        const result = await bridge.execute({ file, files: {}, line: 0, index: 0, options: DEFAULT_OPTIONS }) as SolvedResult;
        expect(result.status).toBe('solved');
        expect(result.command.label).toBe('Default');
        expect(result.command.pos).toBeNull();
    }, 60_000);

    it('stops a long analysis promptly', async () => {
        const own = new Bridge(
            { java: process.env.JAVA_HOME ? path.join(process.env.JAVA_HOME, 'bin', 'java') : 'java', alloyJar: alloyJar!, bridgeJar, maxMemoryMb: 1024, stackKb: 8192 },
            () => undefined, () => undefined, () => undefined
        );
        const file = path.join(root, 'test', 'fixtures', 'slow.als');
        const running = own.execute({ file, files: {}, index: 0, options: { ...DEFAULT_OPTIONS, symmetry: 0 } });
        await new Promise(r => setTimeout(r, 2000));
        const stoppedAt = Date.now();
        own.kill();
        const error = await running.catch(e => e);
        expect(error).toBeInstanceOf(BridgeExitedError);
        expect(error.killed).toBe(true);
        expect(Date.now() - stoppedAt).toBeLessThan(5000);
        expect(own.isAlive).toBe(false);
    }, 30_000);

    it('analyzes unsaved text and reports errors with positions', async () => {
        const error = await execute(0, 'sig A {}\nrun { some B } for 2').catch(e => e);
        expect(error).toBeInstanceOf(BridgeError);
        expect(error.pos).toMatchObject({ line: 2, col: 12 });
    }, 60_000);
});

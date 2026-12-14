/**
 * Runs the real Java bridge against an Alloy jar. Skipped unless the bridge
 * has been built and an Alloy jar is found ($ALLOY_JAR or packages/lib/).
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Bridge, BridgeError, type SolvedResult } from '../src/extension/alloy/bridge.js';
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

    it('analyzes unsaved text and reports errors with positions', async () => {
        const error = await execute(0, 'sig A {}\nrun { some B } for 2').catch(e => e);
        expect(error).toBeInstanceOf(BridgeError);
        expect(error.pos).toMatchObject({ line: 2, col: 12 });
    }, 60_000);
});

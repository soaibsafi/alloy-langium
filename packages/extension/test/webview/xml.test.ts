import { describe, expect, it } from 'vitest';
import { parseXml, solutionXmlToResponse } from '../../src/webview/xml';
import { readAlloyTrace, readXmlStates } from '../../src/webview/viz/core/reader';
import { instanceTree } from '../../src/webview/viz/core/instanceTree';
// Solution XML written by the bridge (A4Solution.writeXML) for test/fixtures/*.als.
import staticXml from '../fixtures/static.xml?raw';
import temporalXml from '../fixtures/temporal.xml?raw';
// Metamodel XML (A4SolutionWriter.writeMetamodel) for the same fixtures.
import staticMetaXml from '../fixtures/static.meta.xml?raw';
import modelMetaXml from '../fixtures/model.meta.xml?raw';
import { makeGraph } from '../../src/webview/viz/core/graphMaker';
import { VizTheme } from '../../src/webview/viz/core/theme';

describe('parseXml', () => {
    it('groups children by tag and decodes attributes', () => {
        const doc = parseXml('<?xml version="1.0"?><!-- c --><a x="1 &amp; &lt;2&gt;"><b y=\'q\'/><b/><c><b/></c></a>');
        expect(doc.a).toEqual({ x: '1 & <2>', b: [{ y: 'q' }, {}], c: [{ b: [{}] }] });
    });

    it('rejects unbalanced documents', () => {
        expect(() => parseXml('<a><b></a>')).toThrow();
        expect(() => parseXml('<a>')).toThrow(/unclosed/);
    });
});

describe('solution XML for the visualizer', () => {
    it('reads a static instance', () => {
        const trace = readAlloyTrace(solutionXmlToResponse(staticXml));
        expect(trace.isTemporal).toBe(false);
        expect(trace.states).toHaveLength(1);
        const model = trace.states[0].model;
        expect(model.types.map(t => t.name)).toEqual(expect.arrayContaining(['Person', 'Man', 'Woman']));
        expect(model.relations.map(r => r.name)).toContain('parent');
        expect(model.sets.map(s => s.name)).toContain('Eve');
    });

    it('reads every state of a temporal trace', () => {
        const response = solutionXmlToResponse(temporalXml);
        const trace = readAlloyTrace(response);
        expect(trace.isTemporal).toBe(true);
        expect(trace.traceLength).toBe(2);
        expect(trace.states).toHaveLength(2);
        expect(readXmlStates(response)).toHaveLength(2);
        expect(instanceTree(readXmlStates(response)[0]).length).toBeGreaterThan(0);
    });

    it('rejects XML that is not a solution', () => {
        expect(() => solutionXmlToResponse('<foo/>')).toThrow(/not an Alloy solution/);
    });
});

describe('metamodel', () => {
    const metrics = { width: (s: string) => s.length * 7, ascent: 10, lineHeight: 13 };

    it('builds the metamodel graph from the sig declarations', () => {
        const trace = readAlloyTrace(solutionXmlToResponse(staticMetaXml));
        const meta = trace.states[0];
        expect(meta.isMetamodel).toBe(true);
        const atoms = meta.atoms.map(a => a.toString());
        // One node per user sig; univ, Int and String are hidden because no field uses them.
        expect(atoms).toEqual(expect.arrayContaining(['Person', 'Man', 'Woman', 'Eve']));
        expect(atoms).not.toContain('univ');
        const rel = (name: string) => meta.model.relations.find(r => r.name === name);
        expect(meta.relation2tuples(rel('extends')!).map(t => t.atoms.map(a => a.toString()).join('->')))
            .toEqual(expect.arrayContaining(['Man->Person', 'Woman->Person']));
        expect(meta.relation2tuples(rel('in')!).map(t => t.atoms.map(a => a.toString()).join('->'))).toEqual(['Eve->Woman']);
        expect(rel('parent')).toBeDefined();
        expect(meta.model.sets.map(s => s.name)).toEqual(expect.arrayContaining(['abstract', 'one']));
        const graph = makeGraph(meta, VizTheme.createDefault(meta.model), { metrics, projection: new Map() } as never);
        expect(graph.nodes.length).toBeGreaterThanOrEqual(4);
    });

    it('marks var sigs in temporal models', () => {
        const meta = readAlloyTrace(solutionXmlToResponse(modelMetaXml)).states[0];
        expect(meta.model.sets.map(s => s.name)).toContain('var');
        expect(meta.atoms.map(a => a.toString())).toEqual(expect.arrayContaining(['Node', 'Root', 'Marked']));
    });
});

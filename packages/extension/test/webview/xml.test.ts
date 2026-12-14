import { describe, expect, it } from 'vitest';
import { parseXml, solutionXmlToResponse } from '../../src/webview/xml';
import { readAlloyTrace, readXmlStates } from '../../src/webview/viz/core/reader';
import { instanceTree } from '../../src/webview/viz/core/instanceTree';
// Solution XML written by the bridge (A4Solution.writeXML) for test/fixtures/*.als.
import staticXml from '../fixtures/static.xml?raw';
import temporalXml from '../fixtures/temporal.xml?raw';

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

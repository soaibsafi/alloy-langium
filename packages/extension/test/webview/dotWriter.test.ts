import { describe, expect, it } from 'vitest';
import { solutionXmlToResponse } from '../../src/webview/xml';
import { readAlloyTrace } from '../../src/webview/viz/core/reader';
import { makeGraph } from '../../src/webview/viz/core/graphMaker';
import { VizTheme } from '../../src/webview/viz/core/theme';
import { graphToDot } from '../../src/webview/viz/core/graph/dotWriter';
import staticXml from '../fixtures/static.xml?raw';

const metrics = { width: (s: string) => s.length * 7, ascent: 10, lineHeight: 13 };

describe('graphToDot (Export to DOT)', () => {
    const state = readAlloyTrace(solutionXmlToResponse(staticXml)).states[0];
    const graph = makeGraph(state, VizTheme.createDefault(state.model), { metrics, projection: new Map() } as never);
    const dot = graphToDot(graph);

    it('writes a digraph as the Alloy visualizer does', () => {
        expect(dot.startsWith('digraph "graph" {\ngraph [fontsize=12]\nnode [fontsize=12]\nedge [fontsize=12]\nrankdir=TB;\n')).toBe(true);
        expect(dot.trimEnd().endsWith('}')).toBe(true);
    });

    it('writes every visible node and edge once', () => {
        const nodeLines = dot.split('\n').filter((l) => /^"N\d+" \[uuid=/.test(l));
        const edgeLines = dot.split('\n').filter((l) => /^"N\d+" -> "N\d+"/.test(l));
        expect(nodeLines.length).toBe(graph.nodes.filter((n) => n.shape !== null).length);
        expect(edgeLines.length).toBeGreaterThan(0);
        expect(nodeLines.every((l) => /shape = "\w+", style = "filled, (solid|dashed|dotted|bold)"\]$/.test(l))).toBe(true);
        expect(edgeLines.every((l) => /dir = "(both|forward|back)", weight = "\d+"\]$/.test(l))).toBe(true);
    });
});

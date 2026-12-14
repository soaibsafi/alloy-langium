/**
 * Writes a laid-out graph as Graphviz DOT: a port of Graph.toString,
 * GraphNode.toString and GraphEdge.toString in edu.mit.csail.sdg.alloy4graph
 * (the Alloy visualizer's "Export to DOT").
 */
import type { DotShape, DotStyle } from '../dot';
import type { Graph, GraphEdge, GraphNode } from './graph';

const SHAPE_DOT: Record<DotShape, string> = {
    Ellipse: 'ellipse',
    Box: 'box',
    Circle: 'circle',
    Egg: 'egg',
    Triangle: 'triangle',
    Diamond: 'diamond',
    Trapezoid: 'trapezium',
    Parallelogram: 'parallelogram',
    House: 'house',
    Hexagon: 'hexagon',
    Octagon: 'octagon',
    'Dbl Circle': 'doublecircle',
    'Dbl Octagon': 'doubleoctagon',
    'Tpl Octagon': 'tripleoctagon',
    'Inv Triangle': 'invtriangle',
    'Inv House': 'invhouse',
    'Inv Trapezoid': 'invtrapezium',
    'Lined Diamond': 'Mdiamond',
    'Lined Square': 'Msquare',
    'Lined Circle': 'Mcircle',
};

const STYLE_DOT: Record<DotStyle, string> = { Solid: 'solid', Dashed: 'dashed', Dotted: 'dotted', Bold: 'bold' };

/** Escapes a string for a double-quoted DOT attribute. */
function esc(s: string): string {
    return s.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\r?\n/g, '\\n');
}

/** #rrggbb in lower case, as Java's Integer.toHexString. */
function hex(color: string): string {
    const c = color.trim().toLowerCase();
    if (/^#[0-9a-f]{6}$/.test(c)) return c.slice(1);
    if (/^#[0-9a-f]{3}$/.test(c)) return c.slice(1).split('').map((d) => d + d).join('');
    return '000000';
}

function nodeDot(n: GraphNode): string {
    const shape = n.shape;
    if (shape === null) return ''; // a virtual node
    const rgb = hex(n.color);
    const text = rgb === 'ff0000' || rgb === '0000ff' || rgb === '000000' ? 'FFFFFF' : '000000';
    const label = n.labelLines.filter((l) => l.length > 0).map(esc).join('\\n');
    return `"N${n.pos}" [uuid="${esc(n.uuid)}", label="${label}", color="#${rgb}", fontcolor = "#${text}", shape = "${SHAPE_DOT[shape]}", style = "filled, ${STYLE_DOT[n.style]}"]\n`;
}

function edgeDot(e: GraphEdge): string {
    if (e.a.shape === null) return ''; // a virtual edge
    // Edges are split through virtual nodes during layout: follow them to the real end.
    let b = e.b;
    while (b.shape === null && b.outs.length > 0) b = b.outs[0].b;
    const color = hex(e.color);
    const dir = e.ahead && e.bhead ? 'both' : e.bhead ? 'forward' : 'back';
    return `"N${e.a.pos}" -> "N${b.pos}" [uuid = "${esc(e.uuid)}", color = "#${color}", fontcolor = "#${color}", style = "${STYLE_DOT[e.style]}", label = "${esc(e.label)}", dir = "${dir}", weight = "${e.weight}"]\n`;
}

export function graphToDot(graph: Graph): string {
    let out = 'digraph "graph" {\ngraph [fontsize=12]\nnode [fontsize=12]\nedge [fontsize=12]\nrankdir=TB;\n';
    for (const e of graph.edges) out += edgeDot(e);
    for (const n of graph.nodes) out += nodeDot(n);
    return out + '}\n';
}

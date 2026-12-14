/** Exports a rendered graph SVG as an .svg or .png file (saved through the extension). */
import { alertDialog, pickOption, saveBlob } from '../../host';
import { graphToDot } from '../core/graph/dotWriter';
import { Graph } from '../core/graph/graph';
import { GRAPH_FONT_FAMILY } from '../core/graph/textMetrics';

/** Returns standalone SVG markup of the graph (no pan/zoom, white background). */
export function graphSvgMarkup(svg: SVGSVGElement, graph: Graph): string {
    const b = graph.bounds();
    const clone = svg.cloneNode(true) as SVGSVGElement;
    clone.querySelectorAll('[data-export="skip"]').forEach((el) => el.remove());
    const content = clone.querySelector('[data-role="graph"]');
    content?.removeAttribute('transform');
    // On screen, lines get thinner as you zoom in; the export uses the unzoomed widths.
    clone.querySelectorAll('[data-sw]').forEach((el) => {
        el.setAttribute('stroke-width', el.getAttribute('data-sw')!);
        el.removeAttribute('data-sw');
    });
    clone.setAttribute('xmlns', 'http://www.w3.org/2000/svg');
    clone.setAttribute('viewBox', `${b.x} ${b.y} ${b.width} ${b.height}`);
    clone.setAttribute('width', String(Math.ceil(b.width)));
    clone.setAttribute('height', String(Math.ceil(b.height)));
    clone.setAttribute('font-family', GRAPH_FONT_FAMILY);
    clone.removeAttribute('class');
    clone.removeAttribute('style');
    const bg = document.createElementNS('http://www.w3.org/2000/svg', 'rect');
    bg.setAttribute('x', String(b.x));
    bg.setAttribute('y', String(b.y));
    bg.setAttribute('width', String(b.width));
    bg.setAttribute('height', String(b.height));
    bg.setAttribute('fill', '#ffffff');
    clone.insertBefore(bg, clone.firstChild);
    return '<?xml version="1.0" encoding="UTF-8"?>\n' + new XMLSerializer().serializeToString(clone);
}

export function download(filename: string, blob: Blob) {
    void saveBlob(filename, blob);
}

export function exportSvg(svg: SVGSVGElement, graph: Graph, filename = 'alloy-instance.svg') {
    download(filename, new Blob([graphSvgMarkup(svg, graph)], { type: 'image/svg+xml' }));
}

/** Graphviz DOT, as the Alloy visualizer's "Export to DOT". */
export function exportDot(graph: Graph, filename = 'alloy-instance.dot') {
    download(filename, new Blob([graphToDot(graph)], { type: 'text/vnd.graphviz' }));
}

/** PNG at a chosen resolution (the Analyzer asks for it, too). */
export async function exportPng(svg: SVGSVGElement, graph: Graph, filename = 'alloy-instance.png') {
    const b = graph.bounds();
    const choices = [1, 2, 3, 4].map((r) => `${r}× — ${Math.ceil(b.width * r)} × ${Math.ceil(b.height * r)} pixels (${r * 72} dpi)`);
    const choice = await pickOption('PNG resolution', choices, choices[1]);
    if (choice === undefined) return;
    const pixelRatio = choices.indexOf(choice) + 1;
    renderPng(svg, graph, filename, pixelRatio);
}

function renderPng(svg: SVGSVGElement, graph: Graph, filename: string, pixelRatio: number) {
    const b = graph.bounds();
    const markup = graphSvgMarkup(svg, graph);
    const img = new Image();
    img.onload = () => {
        const canvas = document.createElement('canvas');
        canvas.width = Math.ceil(b.width * pixelRatio);
        canvas.height = Math.ceil(b.height * pixelRatio);
        const ctx = canvas.getContext('2d');
        if (!ctx) return;
        ctx.scale(pixelRatio, pixelRatio);
        ctx.drawImage(img, 0, 0, b.width, b.height);
        canvas.toBlob((blob) => {
            if (blob) download(filename, blob);
            else alertDialog(`The image is too large to export at ${pixelRatio}×. Choose a smaller resolution, or export as SVG.`);
        }, 'image/png');
    };
    img.src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(markup);
}

/**
 * Converts Alloy's solution XML into the JSON shape the visualizer's reader
 * expects (the shape org.json's XML.toJSONObject produces in the FM Playground
 * backend): attributes become keys and child elements are grouped by tag
 * into arrays. A small parser rather than DOMParser, so it also runs in tests.
 */

export type XmlJson = { [key: string]: string | XmlJson[] };

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };

function decode(text: string): string {
    return text.replace(/&(#x[0-9a-fA-F]+|#[0-9]+|[a-z]+);/g, (whole, e: string) => {
        if (e[0] === '#') {
            const code = e[1] === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
            return Number.isFinite(code) ? String.fromCodePoint(code) : whole;
        }
        return ENTITIES[e] ?? whole;
    });
}

const ATTR = /([A-Za-z_:][-A-Za-z0-9_:.]*)\s*=\s*("([^"]*)"|'([^']*)')/g;

/** Parses XML into nested objects; returns the document element as { tag: object }. */
export function parseXml(xml: string): Record<string, XmlJson> {
    const root: XmlJson = {};
    const stack: XmlJson[] = [root];
    let i = 0;
    while (i < xml.length) {
        const lt = xml.indexOf('<', i);
        if (lt < 0) break;
        if (xml.startsWith('<!--', lt)) {
            const end = xml.indexOf('-->', lt + 4);
            i = end < 0 ? xml.length : end + 3;
            continue;
        }
        if (xml.startsWith('<?', lt) || xml.startsWith('<!', lt)) {
            const end = xml.indexOf('>', lt);
            i = end < 0 ? xml.length : end + 1;
            continue;
        }
        const gt = findTagEnd(xml, lt);
        if (gt < 0) throw new Error('Malformed XML: unterminated tag');
        const raw = xml.slice(lt + 1, gt);
        i = gt + 1;
        if (raw.startsWith('/')) {
            if (stack.length <= 1) throw new Error(`Malformed XML: unexpected </${raw.slice(1).trim()}>`);
            stack.pop();
            continue;
        }
        const selfClosing = raw.endsWith('/');
        const body = selfClosing ? raw.slice(0, -1) : raw;
        const nameMatch = /^[^\s/>]+/.exec(body);
        if (!nameMatch) throw new Error('Malformed XML: missing tag name');
        const tag = nameMatch[0];
        const element: XmlJson = {};
        for (const a of body.slice(tag.length).matchAll(ATTR)) {
            element[a[1]] = decode(a[3] ?? a[4] ?? '');
        }
        const parent = stack[stack.length - 1];
        const siblings = parent[tag];
        if (Array.isArray(siblings)) siblings.push(element);
        else parent[tag] = [element];
        if (!selfClosing) stack.push(element);
    }
    if (stack.length !== 1) throw new Error('Malformed XML: unclosed elements');
    const result: Record<string, XmlJson> = {};
    for (const [tag, value] of Object.entries(root)) {
        if (Array.isArray(value)) result[tag] = value[0];
    }
    return result;
}

function findTagEnd(xml: string, from: number): number {
    let quote: string | undefined;
    for (let k = from + 1; k < xml.length; k++) {
        const c = xml[k];
        if (quote) {
            if (c === quote) quote = undefined;
        } else if (c === '"' || c === "'") {
            quote = c;
        } else if (c === '>') {
            return k;
        }
    }
    return -1;
}

/** The visualizer response for a solution XML string: `{ alloy: { instance: [...] } }`. */
export function solutionXmlToResponse(xml: string): { alloy: XmlJson } {
    const doc = parseXml(xml);
    if (!doc.alloy) throw new Error('This is not an Alloy solution (no <alloy> element).');
    return { alloy: doc.alloy };
}

/**
 * Finds the run/check commands of an Alloy model without the Alloy jar, for
 * code lenses and the command picker. The bridge picks the command to execute
 * by its line, so this only has to agree with Alloy on where commands start.
 */

export interface ScannedCommand {
    /** Index among the module's commands, in source order (Alloy's numbering). */
    index: number
    kind: 'run' | 'check'
    /** The command's name: its label, the predicate/assertion it names, or '' for a block. */
    name: string
    /** 0-based line and column of the command (of its label, if it has one). */
    line: number
    character: number
    /** The command's text up to the end of its line, for display. */
    text: string
}

/** Replaces comments and string literals by spaces, keeping offsets and newlines. */
export function blankCommentsAndStrings(text: string): string {
    const out = text.split('');
    let i = 0;
    const blank = (from: number, to: number) => {
        for (let k = from; k < to && k < out.length; k++) {
            if (out[k] !== '\n' && out[k] !== '\r') out[k] = ' ';
        }
    };
    while (i < text.length) {
        const c = text[i];
        const n = text[i + 1];
        if ((c === '/' && n === '/') || (c === '-' && n === '-')) {
            const end = text.indexOf('\n', i);
            const stop = end < 0 ? text.length : end;
            blank(i, stop);
            i = stop;
        } else if (c === '/' && n === '*') {
            const end = text.indexOf('*/', i + 2);
            const stop = end < 0 ? text.length : end + 2;
            blank(i, stop);
            i = stop;
        } else if (c === '"' && !(i > 0 && /[A-Za-z0-9_'"]/.test(text[i - 1]))) {
            // In Alloy, " is also an identifier character (as in from" or s"): only a
            // quote that does not follow an identifier starts a string literal.
            let k = i + 1;
            while (k < text.length && text[k] !== '"' && text[k] !== '\n') {
                k += text[k] === '\\' ? 2 : 1;
            }
            blank(i, Math.min(k + 1, text.length));
            i = k + 1;
        } else {
            i++;
        }
    }
    return out.join('');
}

const IDENT = String.raw`[A-Za-z_][A-Za-z0-9_'"]*`;
const COMMAND = new RegExp(String.raw`(?:^|[^A-Za-z0-9_'"$/])(?:(${IDENT})\s*:\s*)?(run|check)\b\s*(${IDENT}(?:\s*/\s*${IDENT})*)?`, 'g');

/**
 * Returns the commands of a model, in order. Commands may only appear at the
 * top level, so anything inside braces or parentheses is ignored.
 */
export function scanCommands(text: string): ScannedCommand[] {
    const clean = blankCommentsAndStrings(text);
    const depthAt = braceDepths(clean);
    const lineStarts = [0];
    for (let i = 0; i < clean.length; i++) {
        if (clean[i] === '\n') lineStarts.push(i + 1);
    }
    const lineOf = (offset: number) => {
        let lo = 0;
        let hi = lineStarts.length - 1;
        while (lo < hi) {
            const mid = (lo + hi + 1) >> 1;
            if (lineStarts[mid] <= offset) lo = mid; else hi = mid - 1;
        }
        return lo;
    };
    const result: ScannedCommand[] = [];
    for (const m of clean.matchAll(COMMAND)) {
        const label = m[1];
        const kind = m[2] as 'run' | 'check';
        const target = m[3];
        // The match may start with the character before the command; skip it.
        const commandStart = m.index! + m[0].search(label ? new RegExp(`${escapeRegExp(label)}\\s*:`) : /run|check/);
        if (depthAt[commandStart] !== 0) continue;
        const line = lineOf(commandStart);
        const lineEnd = text.indexOf('\n', commandStart);
        // In "run for 3" the regex takes the keyword "for" as a target name.
        const name = label ?? (target && !/^(for|but|expect)$/.test(target) ? target.replace(/\s+/g, '') : '');
        result.push({
            index: result.length,
            kind,
            name,
            line,
            character: commandStart - lineStarts[line],
            text: text.slice(commandStart, lineEnd < 0 ? text.length : lineEnd).trim()
        });
    }
    return result;
}

function braceDepths(text: string): Int32Array {
    const depth = new Int32Array(text.length + 1);
    let d = 0;
    for (let i = 0; i < text.length; i++) {
        depth[i] = d;
        const c = text[i];
        if (c === '{' || c === '(' || c === '[') d++;
        else if ((c === '}' || c === ')' || c === ']') && d > 0) d--;
    }
    depth[text.length] = d;
    return depth;
}

function escapeRegExp(s: string): string {
    return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * While the user types, the model is incomplete almost all the time. Every LSP
 * feature must cope with the partial AST that the parser recovers: here we
 * "type" models character by character (and delete single characters) and run
 * every feature on each intermediate text, collecting anything that throws.
 */
import { describe, expect, it } from 'vitest';
import type { LangiumDocument } from 'langium';
import { CancellationToken, type Position } from 'vscode-languageserver';
import { parse, services, shared } from './helpers.js';

/** The model from the bug report, typed up to "d" inside the sig body. */
const REPORTED = `sig Book, Addr, Alias {
  d
}
`;

/** Most constructs of the language, to type through. */
const RICH = `module tour/book[Key]
open util/ordering[State] as ord

abstract sig Target {}
sig Addr, Alias extends Target {}
one sig Book { addr: Alias -> lone Target, var names: set Alias }
enum Color { Red, Green }
sig State { owner: lone Book }

fact Acyclic { all a: Alias | a !in a.^(Book.addr) }
fact { always some Book.names }

pred add[b, b": Book, n: Alias, t: Target] {
  let old = b.addr | b".addr = old + n -> t
}
fun lookup[b: Book, n: Alias]: set Addr { n.^(b.addr) & Addr }
assert lookupYields { all b: Book, n: Alias | some lookup[b, n] }
check lookupYields for 4 but 1 Book expect 1
myRun: run add for 3 but exactly 2 State, 5 Int, 1..4 steps
`;

interface Failure { text: string, feature: string, error: string }

async function exercise(text: string, failures: Failure[]): Promise<void> {
    let document: LangiumDocument;
    try {
        document = await parse(text);
    } catch (e) {
        failures.push({ text, feature: 'parse/validate', error: String(e) });
        return;
    }
    const textDocument = { uri: document.uri.toString() };
    const end = document.textDocument.positionAt(text.length);
    // The end of the text (where the user types) and a few positions inside it.
    const positions: Position[] = [end, ...[0.25, 0.5, 0.75].map(f => document.textDocument.positionAt(Math.floor(text.length * f)))];
    const lsp = services.lsp;
    const run = async (feature: string, call: () => unknown) => {
        try {
            await call();
        } catch (e) {
            failures.push({ text, feature, error: e instanceof Error ? (e.stack ?? e.message).split('\n').slice(0, 3).join(' | ') : String(e) });
        }
    };
    await run('documentSymbol', () => lsp.DocumentSymbolProvider?.getSymbols(document, { textDocument }));
    await run('semanticTokens', () => lsp.SemanticTokenProvider?.semanticHighlight(document, { textDocument }, CancellationToken.None));
    await run('foldingRange', () => lsp.FoldingRangeProvider?.getFoldingRanges(document, { textDocument }));
    await run('codeAction', () => lsp.CodeActionProvider?.getCodeActions(document, {
        textDocument, range: { start: { line: 0, character: 0 }, end }, context: { diagnostics: document.diagnostics ?? [] }
    }));
    for (const position of positions) {
        await run('hover', () => lsp.HoverProvider?.getHoverContent(document, { textDocument, position }));
        await run('completion', () => lsp.CompletionProvider?.getCompletion(document, { textDocument, position }));
        await run('signatureHelp', () => lsp.SignatureHelp?.provideSignatureHelp(document, { textDocument, position, context: { isRetrigger: false, triggerKind: 1 } }, CancellationToken.None));
        await run('definition', () => lsp.DefinitionProvider?.getDefinition(document, { textDocument, position }));
        await run('references', () => lsp.ReferencesProvider?.findReferences(document, { textDocument, position, context: { includeDeclaration: true } }));
        await run('documentHighlight', () => lsp.DocumentHighlightProvider?.getDocumentHighlight(document, { textDocument, position }));
        await run('rename', () => lsp.RenameProvider?.prepareRename(document, { textDocument, position }));
    }
    shared.workspace.LangiumDocuments.deleteDocument(document.uri);
    shared.workspace.IndexManager.remove(document.uri);
}

function report(failures: Failure[]): string {
    const byError = new Map<string, Failure>();
    for (const f of failures) {
        const key = `${f.feature}: ${f.error.split(' | ')[0]}`;
        if (!byError.has(key)) byError.set(key, f);
    }
    return [...byError.entries()].map(([key, f]) => `${key}\n    first text: ${JSON.stringify(f.text.slice(-80))}\n    ${f.error}`).join('\n');
}

describe('LSP features while typing', () => {
    for (const [name, model] of [['the reported model', REPORTED], ['a model with most constructs', RICH]] as const) {
        it(`survive every prefix of ${name}`, async () => {
            const failures: Failure[] = [];
            for (let i = 1; i <= model.length; i++) await exercise(model.slice(0, i), failures);
            expect(failures, report(failures)).toEqual([]);
        }, 120_000);
    }

    it('survive deleting any one character of a model', async () => {
        const failures: Failure[] = [];
        for (let i = 0; i < RICH.length; i++) await exercise(RICH.slice(0, i) + RICH.slice(i + 1), failures);
        expect(failures, report(failures)).toEqual([]);
    }, 120_000);
});

import { on } from 'node:events';
import { readFileSync, realpathSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { DocumentValidator, EmptyFileSystem, URI, type LangiumDocument, type LexingDiagnostic, type LexingDiagnosticSeverity } from 'langium';
import { createAlloyServices, isModuleDecl, type AlloyModule, type AlloyServices, type ModulePath } from '../packages/language/out/index.js';

export type Severity = LexingDiagnosticSeverity | 'information';

export interface ReportDiagnostic {
    severity: Severity;
    kind: string;
    message: string;
    path?: string;
    line?: number;
    column?: number;
    code?: string | number;
}

export interface CompletedCheck {
    status: 'accepted' | 'rejected' | 'error';
    milliseconds: number;
    diagnostics: ReportDiagnostic[];
}

type SkippedCheck = { status: 'skipped'; milliseconds?: never; diagnostics: ReportDiagnostic[] };
export type CheckResult = CompletedCheck | SkippedCheck;

export type LangiumWorkerReply =
    | { type: 'ready' }
    | { type: 'syntax'; sizeBytes?: number; syntax: CompletedCheck }
    | { type: 'done'; validation?: CompletedCheck; workspaceBuildMs: number; heapUsed: number };

interface LangiumParse {
    sizeBytes?: number;
    syntax: CompletedCheck;
    document?: LangiumDocument<AlloyModule>;
}

function failedCheck(error: unknown, start: number): CompletedCheck {
    return {
        status: 'error', milliseconds: performance.now() - start,
        diagnostics: [{
            severity: 'error',
            kind: error instanceof Error ? error.name : 'Error',
            message: error instanceof Error ? error.message : String(error),
        }],
    };
}

function parseLangium(services: AlloyServices, file: string, validate: boolean): LangiumParse {
    let start = performance.now();
    let sizeBytes: number | undefined;
    try {
        const bytes = readFileSync(file);
        sizeBytes = bytes.length;
        const text = bytes.toString('utf8');
        start = performance.now();
        const document = validate ? services.shared.workspace.LangiumDocumentFactory.fromString<AlloyModule>(text, URI.file(file)) : undefined;
        const { lexerErrors, lexerReport, parserErrors } = document?.parseResult ?? services.parser.LangiumParser.parse(text);
        const milliseconds = performance.now() - start;
        const lexerDiagnostics: LexingDiagnostic[] = [...lexerErrors, ...(lexerReport?.diagnostics ?? [])];
        const diagnostics: ReportDiagnostic[] = [
            ...lexerDiagnostics.map(({ message, line, column, severity }): ReportDiagnostic => ({
                kind: 'lexer', severity: severity ?? 'error', line, column, message,
            })),
            ...parserErrors.map(({ message, token }): ReportDiagnostic => ({
                kind: 'parser',
                severity: 'error',
                line: Number.isFinite(token.startLine) ? token.startLine : undefined,
                column: Number.isFinite(token.startColumn) ? token.startColumn : undefined,
                message,
            })),
        ];
        const status = diagnostics.some(diagnostic => diagnostic.severity === 'error') ? 'rejected' : 'accepted';
        return { sizeBytes, document, syntax: { status, milliseconds, diagnostics } };
    } catch (error) {
        return { sizeBytes, syntax: failedCheck(error, start) };
    }
}

function localImportPath(file: string, owner: AlloyModule, imported: ModulePath): string | undefined {
    const ownerDirectories = isModuleDecl(owner) ? owner.qualName.names : [];
    let sharedDirectories = 0;
    // Alloy resolves imports relative to the common prefix of the declared module paths.
    while (sharedDirectories < ownerDirectories.length && sharedDirectories < imported.names.length
        && ownerDirectories[sharedDirectories] === imported.names[sharedDirectories]) {
        sharedDirectories++;
    }
    const ascend = ownerDirectories.slice(sharedDirectories).map(() => '..');
    const path = resolve(dirname(file), ...ascend, ...imported.names.slice(sharedDirectories), `${imported.name}.als`);
    try {
        return realpathSync(path);
    } catch (error) {
        if (error instanceof Error && 'code' in error && (error.code === 'ENOENT' || error.code === 'ENOTDIR')) {
            return undefined;
        }
        throw error;
    }
}

function collectLocalDocuments(services: AlloyServices, root: LangiumDocument<AlloyModule>): LangiumDocument<AlloyModule>[] {
    const documents = [root];
    const seen = new Set([root.uri.fsPath]);
    for (const document of documents) {
        const owner = document.parseResult.value;
        for (const { qualName } of owner.import) {
            const file = localImportPath(document.uri.fsPath, owner, qualName);
            if (file === undefined || seen.has(file)) continue;
            seen.add(file);
            const dependency = parseLangium(services, file, true);
            if (dependency.syntax.status === 'accepted' && dependency.document) documents.push(dependency.document);
        }
    }
    return documents;
}

async function validateLangium(services: AlloyServices, document: LangiumDocument<AlloyModule>, workspace: { milliseconds: number }): Promise<CompletedCheck> {
    const { DocumentBuilder, LangiumDocuments } = services.shared.workspace;
    const added: URI[] = [];
    let start = performance.now();
    try {
        const documents = collectLocalDocuments(services, document);
        for (const entry of documents) {
            LangiumDocuments.addDocument(entry);
            added.push(entry.uri);
        }
        const buildStart = performance.now();
        try {
            await DocumentBuilder.build(documents, { validation: false });
        } finally {
            workspace.milliseconds += performance.now() - buildStart;
        }
        start = performance.now();
        const items = await services.validation.DocumentValidator.validateDocument(document);
        const milliseconds = performance.now() - start;
        const severities = ['error', 'warning', 'information', 'hint'] as const;
        const diagnostics = items.map(({ data, code, message, range, severity }): ReportDiagnostic => {
            const dataCode: string | undefined = typeof data?.code === 'string' ? data.code : undefined;
            return {
                kind: dataCode === DocumentValidator.LinkingError ? 'linking' : 'validation',
                severity: severities[(severity ?? 0) - 1] ?? 'information',
                code: code ?? dataCode,
                line: range.start.line + 1,
                column: range.start.character + 1,
                message,
            };
        });
        const status = diagnostics.some(diagnostic => diagnostic.severity === 'error') ? 'rejected' : 'accepted';
        return { status, milliseconds, diagnostics };
    } catch (error) {
        return failedCheck(error, start);
    } finally {
        if (added.length) await DocumentBuilder.update([], added);
    }
}

function send(message: LangiumWorkerReply): Promise<void> {
    return new Promise((resolve, reject) => {
        if (!process.send) {
            reject(new Error('The Langium worker requires an IPC channel'));
            return;
        }
        process.send(message, (error: Error | null) => error ? reject(error) : resolve());
    });
}

async function main() {
    const validate = process.argv.includes('--validate');
    const services = createAlloyServices(EmptyFileSystem).Alloy;
    if (validate) await services.shared.workspace.WorkspaceManager.initializeWorkspace([]);
    const requests = on(process, 'message', { close: ['disconnect'] });
    await send({ type: 'ready' });
    for await (const [file] of requests) {
        if (typeof file !== 'string') throw new Error('Expected a file path from the comparison process');
        const { sizeBytes, syntax, document } = parseLangium(services, file, validate);
        await send({ type: 'syntax', sizeBytes, syntax });
        const workspace = { milliseconds: 0 };
        const validation = document && syntax.status === 'accepted' ? await validateLangium(services, document, workspace) : undefined;
        await send({ type: 'done', validation, workspaceBuildMs: workspace.milliseconds, heapUsed: process.memoryUsage().heapUsed });
    }
}

main().catch((error: unknown) => {
    console.error(error);
    process.exitCode = 1;
    if (process.connected) process.disconnect?.();
});


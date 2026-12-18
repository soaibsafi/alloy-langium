import { fork, spawn } from 'node:child_process';
import { on, once } from 'node:events';
import { closeSync, mkdirSync, openSync, readdirSync, realpathSync, statSync, writeFileSync, writeSync } from 'node:fs';
import { dirname, extname, isAbsolute, join, relative, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import type { CheckResult, CompletedCheck, LangiumWorkerReply, ReportDiagnostic, Severity } from './compare-parsers-langium.js';

type ComparisonOutcome = 'bothAccepted' | 'alloyOnly' | 'langiumOnly' | 'bothRejected' | 'errors' | 'skipped';
type Summary = { total: number } & Record<ComparisonOutcome, number>;

interface ModelResult {
    path: string;
    sizeBytes?: number;
    outcome: ComparisonOutcome;
    alloy: CompletedCheck;
    langium: CheckResult;
    validationOutcome: ComparisonOutcome;
    alloyValidation: CheckResult;
    langiumValidation: CheckResult;
}

interface CompareOptions {
    output: string;
    langiumHeapMb: number;
    json?: boolean;
    validate?: boolean;
    verbose?: boolean;
}

type CsvValue = string | number | undefined;
const stages = ['alloySyntax', 'langiumSyntax', 'alloyValidation', 'langiumValidation'] as const;
type Stage = typeof stages[number];
type Checks = Record<Stage, CheckResult>;
type DiagnosticTotals = Record<Stage, Partial<Record<Severity, Record<string, number>>>>;

const defaultCorpus = fileURLToPath(new URL('../resources/models', import.meta.url));
const defaultJar = fileURLToPath(new URL('../lib/org.alloytools.alloy.dist.jar', import.meta.url));
const defaultOutput = fileURLToPath(new URL('../test-results/parser-comparison.csv', import.meta.url));
const javaSource = fileURLToPath(new URL('../scripts/AlloySyntaxCheck.java', import.meta.url));
const langiumWorker = fileURLToPath(new URL('./compare-parsers-langium.js', import.meta.url));
const defaultLangiumHeapMb = 1024;
const skipped: CheckResult = { status: 'skipped', diagnostics: [] };

function findModels(roots: string[]): string[] {
    const files = new Set<string>();
    const directories = new Set<string>();
    function visitDirectory(directory: string) {
        if (directories.has(directory)) return;
        directories.add(directory);
        for (const entry of readdirSync(directory, { withFileTypes: true })) {
            const path = join(directory, entry.name);
            if (entry.isDirectory()) visitDirectory(path);
            else if (entry.isFile() && extname(path).toLowerCase() === '.als') files.add(path);
        }
    }
    for (const root of roots) {
        const path = realpathSync(root);
        const stats = statSync(path);
        if (stats.isDirectory()) visitDirectory(path);
        else if (stats.isFile() && extname(root).toLowerCase() === '.als') files.add(path);
        else throw new Error(`Expected an Alloy model or a directory at ${root}`);
    }
    return [...files].sort();
}

function* encodePaths(files: string[]) {
    for (const file of files) yield `${Buffer.from(file, 'utf8').toString('base64')}\n`;
}

function analyzerResult(record: string): CompletedCheck {
    const [status, milliseconds, ...fields] = record.split('\t');
    if ((status !== 'accepted' && status !== 'rejected' && status !== 'error') || !Number.isFinite(Number(milliseconds)) || fields.length % 6) {
        throw new Error(`Unexpected Alloy Analyzer output ${JSON.stringify(record)}`);
    }
    const diagnostics: ReportDiagnostic[] = [];
    for (let index = 0; index < fields.length; index += 6) {
        const [severity, kind, encodedPath, line, column, message] = fields.slice(index, index + 6);
        if (severity !== 'error' && severity !== 'warning') {
            throw new Error(`Unexpected Alloy Analyzer diagnostic severity ${JSON.stringify(severity)}`);
        }
        const file = Buffer.from(encodedPath, 'base64').toString('utf8');
        diagnostics.push({
            severity,
            kind,
            path: isAbsolute(file) ? relative(process.cwd(), file) : file || undefined,
            line: Number(line) || undefined,
            column: Number(column) || undefined,
            message: Buffer.from(message, 'base64').toString('utf8'),
        });
    }
    return { status, milliseconds: Number(milliseconds), diagnostics };
}

async function startLangiumWorker(validate: boolean, heapMb: number) {
    const child = fork(langiumWorker, validate ? ['--validate'] : [], {
        execArgv: [`--max-old-space-size=${heapMb}`],
        stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
    });
    const messages = on(child, 'message', { close: ['close'] });
    const closed = new Promise<string>(resolve => child.once('close', (code, signal) => resolve(signal ?? `exit ${code}`)));
    async function next(): Promise<LangiumWorkerReply | undefined> {
        const reply = await messages.next();
        return reply.done ? undefined : reply.value[0];
    }
    const worker = { child, closed, next, completed: 0, outOfMemory: false, stderr: '' };
    child.stderr?.setEncoding('utf8');
    child.stderr?.on('data', (chunk: string) => {
        const output = worker.stderr + chunk;
        worker.outOfMemory ||= /JavaScript heap out of memory/i.test(output);
        worker.stderr = output.slice(-8192);
    });
    try {
        if ((await next())?.type === 'ready') return worker;
        throw new Error(`Langium worker failed to start (heap limit ${heapMb} MiB)${worker.stderr ? `\n${worker.stderr.trim()}` : ''}`);
    } catch (error) {
        child.kill();
        await closed;
        throw error;
    }
}

function createLangiumRunner(validate: boolean, heapMb: number) {
    let worker: Awaited<ReturnType<typeof startLangiumWorker>> | undefined;
    async function close() {
        const active = worker;
        worker = undefined;
        if (active) {
            active.child.kill();
            await active.closed;
        }
    }
    async function check(file: string): Promise<{ sizeBytes?: number; syntax: CheckResult; validation: CheckResult; workspaceBuildMs: number }> {
        while (true) {
            if (worker && !worker.child.connected) await close();
            const active = worker ??= await startLangiumWorker(validate, heapMb);
            const start = performance.now();
            let parsed: Extract<LangiumWorkerReply, { type: 'syntax' }> | undefined;
            try {
                await new Promise<void>((resolve, reject) => {
                    active.child.send(file, error => error ? reject(error) : resolve());
                });
                const syntax = await active.next();
                if (syntax?.type === 'syntax') {
                    parsed = syntax;
                    const done = await active.next();
                    if (done?.type === 'done') {
                        active.completed++;
                        if (active.stderr) console.error(active.stderr.trim());
                        active.stderr = '';
                        if (done.heapUsed >= heapMb * 1024 * 1024 * 0.75) await close();
                        return { sizeBytes: syntax.sizeBytes, syntax: syntax.syntax, validation: done.validation ?? skipped, workspaceBuildMs: done.workspaceBuildMs };
                    }
                    if (done) throw new Error(`Unexpected Langium worker reply ${done.type}`);
                } else if (syntax) {
                    throw new Error(`Unexpected Langium worker reply ${syntax.type}`);
                }
            } catch (error) {
                if (active.child.connected) throw error;
            }
            const exit = await active.closed;
            worker = undefined;
            // Retry on a fresh heap so prior models cannot cause this model to be skipped.
            if (active.outOfMemory && active.completed > 0) {
                console.error(`Retrying ${JSON.stringify(relative(process.cwd(), file))} in a fresh Langium worker after heap exhaustion`);
                continue;
            }
            const failure: CheckResult = active.outOfMemory
                ? { status: 'skipped', diagnostics: [{ severity: 'warning', kind: 'HeapLimitExceeded', message: `Langium exceeded its ${heapMb} MiB old-space heap limit.` }] }
                : { status: 'error', milliseconds: performance.now() - start, diagnostics: [{ severity: 'error', kind: 'WorkerExit', message: `Langium worker stopped (${exit}). ${active.stderr.trim()}`.trim() }] };
            return {
                sizeBytes: parsed?.sizeBytes,
                syntax: validate && parsed ? parsed.syntax : failure,
                validation: validate && parsed ? failure : skipped,
                workspaceBuildMs: 0,
            };
        }
    }
    return { check, close };
}

function outcome(alloy: CheckResult, langium: CheckResult): ComparisonOutcome {
    if (alloy.status === 'error' || langium.status === 'error') return 'errors';
    if (alloy.status === 'skipped' || langium.status === 'skipped') return 'skipped';
    if (alloy.status === 'accepted') return langium.status === 'accepted' ? 'bothAccepted' : 'alloyOnly';
    return langium.status === 'accepted' ? 'langiumOnly' : 'bothRejected';
}

function emptySummary(total: number): Summary {
    return { total, bothAccepted: 0, alloyOnly: 0, langiumOnly: 0, bothRejected: 0, errors: 0, skipped: 0 };
}

function csvFields(model: ModelResult, checks: Checks) {
    const fields: Record<string, CsvValue> = { path: model.path, sizeBytes: model.sizeBytes, syntaxOutcome: model.outcome, validationOutcome: model.validationOutcome };
    for (const stage of stages) {
        const check = checks[stage];
        fields[`${stage}Status`] = check.status;
        fields[`${stage}Ms`] = check.milliseconds?.toFixed(3);
        fields[`${stage}Errors`] = check.diagnostics.filter(d => d.severity === 'error').length;
        fields[`${stage}Warnings`] = check.diagnostics.filter(d => d.severity === 'warning').length;
        fields[`${stage}Diagnostics`] = JSON.stringify(check.diagnostics);
    }
    fields.langiumLexerErrors = model.langium.diagnostics.filter(d => d.kind === 'lexer' && d.severity === 'error').length;
    fields.langiumParserErrors = model.langium.diagnostics.filter(d => d.kind === 'parser').length;
    fields.langiumLinkingErrors = model.langiumValidation.diagnostics.filter(d => d.kind === 'linking' && d.severity === 'error').length;
    return fields;
}

function csvLine(fields: CsvValue[]): string {
    return fields.map(field => field == null ? '' : `"${String(field).replace(/"/g, '""')}"`).join(',') + '\n';
}

function logModel(model: ModelResult, validate?: boolean) {
    const { path, alloy, langium, alloyValidation, langiumValidation } = model;
    console.error(`${JSON.stringify(path)} syntax ${model.outcome}${validate ? `, validation ${model.validationOutcome}` : ''}`);
    const checks = [['Alloy syntax', alloy], ['Langium syntax', langium], ['Alloy validation', alloyValidation], ['Langium validation', langiumValidation]] as const;
    for (const [label, check] of checks) {
        if (check.status === 'skipped' && !check.diagnostics.length) continue;
        const timing = check.status === 'skipped' ? '' : ` (${check.milliseconds.toFixed(3)} ms)`;
        console.error(`  ${label} ${check.status}${timing}`);
        for (const { severity, kind, path: diagnosticPath, line, column, message } of check.diagnostics) {
            const location = line ? ` ${diagnosticPath ?? path}:${line}:${column ?? 1}` : '';
            console.error(`    ${severity} (${kind})${location} ${message}`);
        }
    }
}

function printSummary(label: string, summary: Summary) {
    console.log(label);
    console.log(`  Both accepted     ${summary.bothAccepted}`);
    console.log(`  Alloy only        ${summary.alloyOnly}`);
    console.log(`  Langium only      ${summary.langiumOnly}`);
    console.log(`  Both rejected     ${summary.bothRejected}`);
    console.log(`  Comparison errors ${summary.errors}`);
    console.log(`  Skipped           ${summary.skipped}`);
}

async function writeJson(chunk: string) {
    if (!process.stdout.write(chunk)) await once(process.stdout, 'drain');
}

async function compare(files: string[], jar: string, roots: string[], options: CompareOptions) {
    const { json, output, validate, verbose, langiumHeapMb } = options;
    const langiumRunner = createLangiumRunner(validate ?? false, langiumHeapMb);
    const summary = emptySummary(files.length);
    const validationSummary = validate ? emptySummary(files.length) : undefined;
    const summaryPath = output.slice(0, -extname(output).length) + '.summary.json';
    const diagnostics: DiagnosticTotals = { alloySyntax: {}, langiumSyntax: {}, alloyValidation: {}, langiumValidation: {} };
    const args = ['--class-path', jar, javaSource];
    if (validate) args.push('--validate');
    const report = { jar, roots, directory: process.cwd(), summary, validationSummary, diagnostics, langiumHeapMb, langiumWorkspaceBuildMs: validate ? 0 : undefined };
    mkdirSync(dirname(output), { recursive: true });
    writeFileSync(summaryPath, JSON.stringify({ ...report, complete: false }, null, 2) + '\n');
    if (json) await writeJson('{\n  "models": [');
    const csv = openSync(output, 'w');
    const java = spawn('java', args, { stdio: ['pipe', 'pipe', 'inherit'] });
    const records = createInterface({ input: java.stdout, crlfDelay: Infinity });

    async function readResults() {
        let index = 0;
        for await (const record of records) {
            const file = files[index++];
            if (file === undefined) throw new Error('Alloy Analyzer returned more results than requested');
            const path = relative(process.cwd(), file);
            const [alloySyntaxRecord, alloyValidationRecord, ...extra] = record.split('|');
            if (alloyValidationRecord === undefined || extra.length) {
                throw new Error(`Unexpected Alloy Analyzer output ${JSON.stringify(record)}`);
            }
            const alloy = analyzerResult(alloySyntaxRecord);
            const alloyValidation = alloyValidationRecord === 'skipped' ? skipped : analyzerResult(alloyValidationRecord);
            const { sizeBytes, syntax: langium, validation: langiumValidation, workspaceBuildMs } = await langiumRunner.check(file);
            if (report.langiumWorkspaceBuildMs !== undefined) report.langiumWorkspaceBuildMs += workspaceBuildMs;
            const result = outcome(alloy, langium);
            const validationOutcome = outcome(alloyValidation, langiumValidation);
            summary[result]++;
            if (validationSummary) validationSummary[validationOutcome]++;
            const model: ModelResult = { path, sizeBytes, outcome: result, alloy, langium, validationOutcome, alloyValidation, langiumValidation };
            const checks: Checks = { alloySyntax: alloy, langiumSyntax: langium, alloyValidation, langiumValidation };
            for (const stage of stages) {
                for (const { kind, severity } of checks[stage].diagnostics) {
                    const counts = diagnostics[stage][severity] ??= {};
                    counts[kind] = (counts[kind] ?? 0) + 1;
                }
            }
            const fields = csvFields(model, checks);
            if (index === 1) writeSync(csv, csvLine(Object.keys(fields)));
            writeSync(csv, csvLine(Object.values(fields)));
            if (json) await writeJson(`${index === 1 ? '' : ','}\n    ${JSON.stringify(model)}`);
            const heapSkipped = (langium.status === 'skipped' && langium.diagnostics.length > 0)
                || (langiumValidation.status === 'skipped' && langiumValidation.diagnostics.length > 0);
            if (verbose || result === 'errors' || validationOutcome === 'errors' || heapSkipped) logModel(model, validate);
            else if (index % 100 === 0) console.error(`Processed ${index} of ${files.length} models`);
        }
        return index;
    }

    const reading = readResults();
    try {
        const [[code, signal], , count] = await Promise.all([
            once(java, 'close'),
            pipeline(Readable.from(encodePaths(files)), java.stdin),
            reading,
        ]);
        if (code !== 0) throw new Error(`Alloy Analyzer Java process failed (${signal ?? `exit ${code}`})`);
        if (count !== files.length) throw new Error(`Alloy Analyzer returned ${count} of ${files.length} results`);
    } finally {
        records.close();
        java.kill();
        await reading.catch(() => {});
        await langiumRunner.close();
        closeSync(csv);
    }

    writeFileSync(summaryPath, JSON.stringify({ ...report, complete: true }, null, 2) + '\n');
    console.error(`Saved ${output} and ${summaryPath}`);
    if (json) {
        // Append the report fields to the open JSON object after the streamed model rows.
        await writeJson(`\n  ],\n${JSON.stringify(report, null, 2).slice(2)}\n`);
    } else {
        printSummary(`Syntax comparison across ${summary.total} Alloy models`, summary);
        if (validationSummary) printSummary('Validation comparison', validationSummary);
    }
    if (summary.errors || validationSummary?.errors) process.exitCode = 1;
}

async function main() {
    const { values, positionals } = parseArgs({
        allowPositionals: true,
        options: {
            help: { type: 'boolean', short: 'h' }, jar: { type: 'string' }, json: { type: 'boolean' },
            output: { type: 'string', short: 'o' }, validate: { type: 'boolean' }, verbose: { type: 'boolean', short: 'v' },
            'langium-heap-mb': { type: 'string' },
        },
    });
    if (values.help) {
        console.log(`Usage: npm run compare:parsers -- [options] [<file.als|directory> ...]

Directories are searched recursively. The default corpus is resources/models.
  --validate          Also check imports, linking and semantic diagnostics
  --langium-heap-mb N  Set the Langium worker old-space heap limit in MiB (default ${defaultLangiumHeapMb})
  --verbose, -v       Print per-model outcomes and diagnostics to stderr
  --output, -o PATH   Save the CSV and its summary (default test-results/parser-comparison.csv)
  --jar PATH          Use a different Alloy Analyzer JAR
  --json              Print the full JSON report to stdout`);
        return;
    }
    const roots = positionals.length ? positionals : [defaultCorpus];
    const files = findModels(roots);
    if (!files.length) throw new Error('No Alloy (.als) models found');
    const jar = resolve(values.jar ?? defaultJar);
    if (!statSync(jar).isFile()) throw new Error(`Expected an Alloy Analyzer JAR at ${jar}`);
    const output = resolve(values.output ?? defaultOutput);
    if (extname(output).toLowerCase() !== '.csv') throw new Error('Expected a .csv path for --output');
    const langiumHeapMb = values['langium-heap-mb'] === undefined ? defaultLangiumHeapMb : Number(values['langium-heap-mb']);
    if (!Number.isSafeInteger(langiumHeapMb) || langiumHeapMb < 1) throw new Error('Expected a positive integer for --langium-heap-mb');
    await compare(files, jar, roots, { ...values, output, langiumHeapMb });
}

main().catch((error: unknown) => {
    console.error(`Parser comparison failed. ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
});

package de.buw.alloy.bridge;

import java.io.BufferedReader;
import java.io.FileDescriptor;
import java.io.FileOutputStream;
import java.io.InputStreamReader;
import java.io.PrintStream;
import java.io.PrintWriter;
import java.io.StringReader;
import java.io.StringWriter;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Collections;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.BlockingQueue;
import java.util.concurrent.LinkedBlockingQueue;

import edu.mit.csail.sdg.alloy4.A4Reporter;
import edu.mit.csail.sdg.alloy4.Err;
import edu.mit.csail.sdg.alloy4.ErrorWarning;
import edu.mit.csail.sdg.alloy4.Pair;
import edu.mit.csail.sdg.alloy4.Pos;
import edu.mit.csail.sdg.alloy4.Util;
import edu.mit.csail.sdg.alloy4.Version;
import edu.mit.csail.sdg.alloy4.XMLNode;
import edu.mit.csail.sdg.ast.Command;
import edu.mit.csail.sdg.ast.Expr;
import edu.mit.csail.sdg.ast.ExprVar;
import edu.mit.csail.sdg.ast.Sig;
import edu.mit.csail.sdg.parser.CompModule;
import edu.mit.csail.sdg.parser.CompUtil;
import edu.mit.csail.sdg.translator.A4Options;
import edu.mit.csail.sdg.translator.A4Solution;
import edu.mit.csail.sdg.translator.A4SolutionReader;
import edu.mit.csail.sdg.translator.A4SolutionWriter;
import edu.mit.csail.sdg.translator.TranslateAlloyToKodkod;
import kodkod.engine.satlab.SATFactory;

/**
 * Bridge between the VS Code extension and the Alloy API of a user-supplied
 * Alloy jar. It reads one JSON request per line on stdin and writes one JSON
 * message per line on stdout:
 *
 * <pre>
 * request      {"id": 1, "method": "execute", "params": {...}}
 * response     {"id": 1, "result": {...}}  or  {"id": 1, "error": {"message": ..., "pos": ...}}
 * notification {"method": "log", "params": {"text": ...}}
 * </pre>
 *
 * Requests are handled one at a time. To cancel a long analysis, the extension
 * kills the process. Only the most recent solution is kept, as in the Alloy
 * Analyzer, so "enumerate" and "eval" refer to it by its id.
 */
public final class AlloyBridge {

    private static final String PROTOCOL_VERSION = "1";

    private final PrintStream    out;
    private CompModule           world;
    private A4Solution           solution;
    private Command              command;
    private int                  solutionId;
    /** String forms of the solutions shown so far, to skip repeats like the Analyzer. */
    private final Set<String>    seen = new LinkedHashSet<>();

    private AlloyBridge(PrintStream out) {
        this.out = out;
    }

    public static void main(String[] args) throws Exception {
        // Keep stdout for the protocol: anything Alloy prints goes to stderr.
        PrintStream protocol = new PrintStream(new FileOutputStream(FileDescriptor.out), true, "UTF-8");
        System.setOut(System.err);
        // Like Alloy's launcher: make the CNF and KK output "solvers" available.
        try {
            A4Solution.addTransformers(SATFactory.extensions);
        } catch (LinkageError e) {
            // older Alloy jars
        }
        AlloyBridge bridge = new AlloyBridge(protocol);

        // Requests run one at a time on a worker thread with the configured stack size
        // (deeply nested models need a big stack). The main thread keeps reading stdin,
        // so a "cancel" or a closed stdin (VS Code went away) stops an analysis at once.
        BlockingQueue<String> requests = new LinkedBlockingQueue<>();
        Thread worker = new Thread(null, () -> {
            try {
                while (bridge.handle(requests.take())) {
                    // next request
                }
            } catch (InterruptedException e) {
                // exiting
            }
            exit(0);
        }, "alloy-worker", Long.getLong("alloy.bridge.stack", 0L));
        worker.setDaemon(true);
        worker.start();

        BufferedReader in = new BufferedReader(new InputStreamReader(System.in, StandardCharsets.UTF_8));
        String line;
        while ((line = in.readLine()) != null) {
            if (line.trim().isEmpty())
                continue;
            if (isCancel(line))
                exit(3);
            requests.put(line);
        }
        exit(0);
    }

    private static boolean isCancel(String line) {
        try {
            return "cancel".equals(Json.asObject(Json.parse(line)).get("method"));
        } catch (RuntimeException e) {
            return false;
        }
    }

    /**
     * Exits, first stopping child processes such as electrod and the model checkers
     * it runs, which would otherwise outlive the bridge. System.exit also runs the
     * shutdown hooks that remove the extracted native solver libraries.
     */
    private static void exit(int code) {
        try {
            ProcessHandle.current().descendants().forEach(ProcessHandle::destroyForcibly);
        } catch (RuntimeException e) {
            // best effort
        }
        System.exit(code);
    }

    // ------------------------------------------------------------------ dispatch

    /** Handles one request line; returns false when the bridge should exit. */
    private boolean handle(String line) {
        Object id = null;
        try {
            Map<String,Object> request = Json.asObject(Json.parse(line));
            id = request.get("id");
            String method = String.valueOf(request.get("method"));
            Map<String,Object> params = request.get("params") == null ? new LinkedHashMap<>() : Json.asObject(request.get("params"));
            Object result;
            switch (method) {
                case "info" :
                    result = info();
                    break;
                case "commands" :
                    result = commands(params);
                    break;
                case "execute" :
                    result = execute(params);
                    break;
                case "enumerate" :
                    result = enumerate(params);
                    break;
                case "eval" :
                    result = eval(params);
                    break;
                case "metamodel" :
                    result = metamodel(params);
                    break;
                case "shutdown" :
                    respond(id, Collections.emptyMap());
                    return false;
                default :
                    throw new IllegalArgumentException("Unknown method: " + method);
            }
            respond(id, result);
        } catch (Throwable e) {
            // Out of memory or stack, wherever it surfaced: give the Analyzer's advice.
            for (Throwable t = e; t != null; t = t.getCause()) {
                if (t instanceof OutOfMemoryError) {
                    respondError(id, "The solver ran out of memory! Try simplifying your model or reducing the scope, or increase the maximum memory (alloy.analyzer.maxMemory).", null, "memory");
                    return true;
                }
                if (t instanceof StackOverflowError) {
                    respondError(id, "The solver ran out of stack space! Try simplifying your model or reducing the scope, or increase the maximum stack (alloy.analyzer.maxStack).", null, "memory");
                    return true;
                }
                if (t.getClass().getSimpleName().equals("HigherOrderDeclException")) {
                    respondError(id, "Analysis cannot be performed since it requires higher-order quantification that could not be skolemized.", null, "type");
                    return true;
                }
            }
            if (e instanceof Err) {
                Err err = (Err) e;
                respondError(id, err.msg, err.pos, kindOf(err));
                return true;
            }
            String message = e.getMessage() == null ? e.toString() : e.getMessage();
            respondError(id, message, null, e instanceof IllegalArgumentException || e instanceof IllegalStateException ? "request" : "fatal");
            e.printStackTrace(System.err);
        }
        return true;
    }

    private static String kindOf(Err e) {
        String name = e.getClass().getSimpleName();
        if (name.equals("ErrorSyntax"))
            return "syntax";
        if (name.equals("ErrorType"))
            return "type";
        if (name.equals("ErrorAPI"))
            return "api";
        return "fatal";
    }

    // ------------------------------------------------------------------ methods

    private Map<String,Object> info() {
        Map<String,Object> result = new LinkedHashMap<>();
        result.put("protocol", PROTOCOL_VERSION);
        result.put("alloyVersion", Version.version());
        result.put("javaVersion", System.getProperty("java.version"));
        List<Object> solvers = new ArrayList<>();
        for (SATFactory f : SATFactory.getAllSolvers()) {
            Map<String,Object> s = new LinkedHashMap<>();
            s.put("id", f.id());
            s.put("name", f.name());
            s.put("type", f.type());
            s.put("present", safePresent(f));
            s.put("prover", f.prover());
            s.put("incremental", f.incremental());
            s.put("unbounded", f.unbounded());
            s.put("transformer", f.isTransformer());
            solvers.add(s);
        }
        result.put("solvers", solvers);
        return result;
    }

    private static boolean safePresent(SATFactory f) {
        try {
            return f.isPresent();
        } catch (Throwable t) {
            return false;
        }
    }

    private Map<String,Object> commands(Map<String,Object> params) throws Err {
        List<String> warnings = new ArrayList<>();
        CompModule module = parse(params, warnings, null);
        Map<String,Object> result = new LinkedHashMap<>();
        result.put("commands", describeCommands(module));
        return result;
    }

    private Map<String,Object> execute(Map<String,Object> params) throws Err {
        Map<String,Object> optionParams = params.get("options") == null ? new LinkedHashMap<>() : Json.asObject(params.get("options"));
        List<Object> warnings = new ArrayList<>();
        Reporter rep = new Reporter(warnings);
        List<String> unused = new ArrayList<>();
        CompModule module = parse(params, unused, rep);

        boolean allowWarnings = Json.bool(optionParams, "allowWarnings", false);
        if (!warnings.isEmpty() && !allowWarnings) {
            Map<String,Object> result = new LinkedHashMap<>();
            result.put("status", "warnings");
            result.put("warnings", warnings);
            return result;
        }

        List<Command> all = module.getAllCommands();
        if (all.isEmpty())
            throw new IllegalArgumentException("This model has no run or check commands.");
        Command cmd = pickCommand(all, params);

        A4Options options = options(optionParams, Json.str(params, "file", ""));
        String tempDirectory = Json.str(params, "tempDirectory", null);
        if (tempDirectory != null) {
            new java.io.File(tempDirectory).mkdirs();
            options.tempDirectory = tempDirectory;
        }
        log("Executing \"" + cmd + "\"");

        // Release the previous solver before starting a new one.
        solution = null;
        world = null;
        command = null;
        seen.clear();

        long start = System.nanoTime();
        // As the Analyzer and the CLI do; for the book's models this shows the book's instances.
        A4Solution sol = TranslateAlloyToKodkod.execute_commandFromBook(rep, module.getAllReachableSigs(), cmd, options);
        long elapsed = (System.nanoTime() - start) / 1_000_000;

        // Transformer "solvers" (CNF, KK, electrod.elo) write a file instead of solving.
        if (rep.output != null) {
            Map<String,Object> result = new LinkedHashMap<>();
            result.put("status", "transformed");
            result.put("output", rep.output);
            result.put("command", describeCommand(cmd));
            result.put("durationMs", elapsed);
            result.put("warnings", warnings);
            return result;
        }

        world = module;
        command = cmd;
        solution = sol;
        solutionId++;
        if (sol.satisfiable())
            seen.add(sol.toString());
        Map<String,Object> result = describeSolution(sol, elapsed, options);
        if (!sol.satisfiable() && rep.coreBefore >= 0) {
            Map<String,Object> minimized = new LinkedHashMap<>();
            minimized.put("before", rep.coreBefore);
            minimized.put("after", rep.coreAfter);
            result.put("coreMinimized", minimized);
        }
        result.put("warnings", warnings);
        return result;
    }

    /** The metamodel of the model (its sigs and fields), as the Analyzer's "Show Metamodel". */
    private Map<String,Object> metamodel(Map<String,Object> params) throws Err {
        long start = System.nanoTime();
        CompModule module = parse(params, new ArrayList<>(), null);
        StringWriter sw = new StringWriter();
        PrintWriter pw = new PrintWriter(sw);
        pw.print("<alloy builddate=\"" + Version.buildDate() + "\">\n\n");
        String file = Json.str(params, "file", "");
        A4SolutionWriter.writeMetamodel(module.getAllReachableSigs(), Util.canon(file).replace('\\', '/'), pw);
        pw.print("\n</alloy>");
        pw.flush();
        Map<String,Object> result = new LinkedHashMap<>();
        result.put("xml", sw.toString());
        result.put("durationMs", (System.nanoTime() - start) / 1_000_000);
        return result;
    }

    private Map<String,Object> enumerate(Map<String,Object> params) throws Err {
        A4Solution sol = currentSolution(params);
        if (!sol.satisfiable())
            throw new IllegalStateException("This command is unsatisfiable, so there are no solutions to enumerate.");
        if (!sol.isIncremental())
            throw new IllegalStateException("This solution was not generated by an incremental SAT solver. Choose SAT4J or MiniSat to enumerate solutions.");
        String mode = Json.str(params, "mode", "next");
        int state = (int) Json.num(params, "state", 0);
        int op;
        switch (mode) {
            case "next" :
                op = -3;
                break;
            case "config" :
                op = -1;
                break;
            case "trace" :
                op = -2;
                break;
            case "init" :
                op = 0;
                break;
            case "fork" :
                op = state + 1;
                break;
            default :
                throw new IllegalArgumentException("Unknown enumeration mode: " + mode);
        }
        long start = System.nanoTime();
        A4Solution next = sol;
        // Kodkod sometimes repeats a solution; skip repeats like the Analyzer does.
        for (int tries = 0; tries <= 100; tries++) {
            next = next.fork(op);
            if (!next.satisfiable() || seen.add(next.toString()))
                break;
        }
        long elapsed = (System.nanoTime() - start) / 1_000_000;
        if (!next.satisfiable()) {
            Map<String,Object> result = new LinkedHashMap<>();
            result.put("status", "exhausted");
            result.put("solutionId", solutionId);
            result.put("durationMs", elapsed);
            return result;
        }
        solution = next;
        solutionId++;
        return describeSolution(next, elapsed, null);
    }

    private Map<String,Object> eval(Map<String,Object> params) throws Err {
        A4Solution sol = currentSolution(params);
        if (!sol.satisfiable())
            throw new IllegalStateException("There is no instance to evaluate against.");
        String text = Json.str(params, "expr", "").trim();
        int state = (int) Json.num(params, "state", 0);
        Map<String,Object> result = new LinkedHashMap<>();
        if (text.isEmpty()) {
            result.put("value", "");
            return result;
        }
        // As in the Analyzer's evaluator, atoms and skolems can be named directly:
        // only those of this solution, so names from earlier solutions are unknown.
        world.clearGlobals();
        for (ExprVar a : sol.getAllAtoms())
            world.addGlobal(a.label, a);
        for (ExprVar a : sol.getAllSkolems())
            world.addGlobal(a.label, a);
        Expr expr = CompUtil.parseOneExpression_fromString(world, text);
        Object value = sol.eval(expr, Math.max(0, Math.min(state, sol.getTraceLength() - 1)));
        result.put("value", String.valueOf(value));
        return result;
    }

    // ------------------------------------------------------------------ helpers

    private A4Solution currentSolution(Map<String,Object> params) {
        if (solution == null)
            throw new IllegalStateException("No solution is available. Execute a command first.");
        int id = (int) Json.num(params, "solutionId", solutionId);
        if (id != solutionId)
            throw new IllegalStateException("This solution is no longer current. Only the most recent solution can be explored; execute the command again.");
        return solution;
    }

    /**
     * Parses the model. "file" is the main module's path; "files" maps paths to
     * the text of open editors so unsaved edits are analyzed.
     */
    private CompModule parse(Map<String,Object> params, List<String> warnings, A4Reporter rep) throws Err {
        String file = Json.str(params, "file", null);
        if (file == null)
            throw new IllegalArgumentException("Missing 'file'.");
        Map<String,String> loaded = new LinkedHashMap<>();
        Object files = params.get("files");
        if (files != null) {
            for (Map.Entry<String,Object> e : Json.asObject(files).entrySet())
                loaded.put(Util.canon(e.getKey()), String.valueOf(e.getValue()));
        }
        Map<String,Object> options = params.get("options") == null ? new LinkedHashMap<>() : Json.asObject(params.get("options"));
        int resolutionMode = Json.bool(options, "implicitThis", false) ? 2 : 1;
        return CompUtil.parseEverything_fromFile(rep == null ? A4Reporter.NOP : rep, loaded, file, resolutionMode);
    }

    private static Command pickCommand(List<Command> all, Map<String,Object> params) {
        // Prefer the command at the requested source line: indexes shift while editing.
        if (params.get("line") != null) {
            int line = (int) Json.num(params, "line", -1);
            for (Command c : all)
                if (c.pos != null && c.pos.y == line)
                    return c;
        }
        int index = (int) Json.num(params, "index", 0);
        if (index < 0 || index >= all.size())
            throw new IllegalArgumentException("There is no command with index " + index + "; the model has " + all.size() + ".");
        return all.get(index);
    }

    /**
     * The solution as read back from its XML, as the Analyzer's visualizer
     * formats its Table view (VizGUI uses originalA4). In the solver's own
     * solution, format() lists the sigs with Kodkod's atom names (Person$0)
     * but evaluates the fields with the renamed atoms (Man$0), so the joins
     * come out empty; in the read-back solution both are the same names.
     * Falls back to the solver's solution if the XML cannot be read.
     */
    private static A4Solution reread(String xml, A4Solution sol) {
        try {
            return A4SolutionReader.read(new ArrayList<Sig>(), new XMLNode(new StringReader(xml)));
        } catch (Throwable e) {
            return sol;
        }
    }

    private static List<Object> describeCommands(CompModule module) {
        List<Object> list = new ArrayList<>();
        int i = 0;
        for (Command c : module.getAllCommands()) {
            Map<String,Object> m = new LinkedHashMap<>();
            m.put("index", i++);
            m.put("label", c.label);
            m.put("check", c.check);
            m.put("text", c.toString());
            m.put("expects", c.expects);
            m.put("pos", pos(c.pos));
            list.add(m);
        }
        return list;
    }

    private Map<String,Object> describeSolution(A4Solution sol, long elapsedMs, A4Options options) throws Err {
        Map<String,Object> result = new LinkedHashMap<>();
        result.put("status", "solved");
        result.put("solutionId", solutionId);
        result.put("command", describeCommand(command));
        result.put("satisfiable", sol.satisfiable());
        result.put("incremental", sol.isIncremental());
        result.put("durationMs", elapsedMs);
        if (sol.satisfiable()) {
            result.put("traceLength", sol.getTraceLength());
            result.put("loopState", sol.getLoopState());
            result.put("hasConfigs", hasConfigs(sol));
            StringWriter sw = new StringWriter();
            PrintWriter pw = new PrintWriter(sw);
            sol.writeXML(pw, world.getAllReachableUserDefinedFunc(), Collections.<String,String> emptyMap());
            pw.flush();
            result.put("xml", sw.toString());
            // Per state, as the visualizer's Text and Table views show them.
            List<Object> texts = new ArrayList<>();
            List<Object> tables = new ArrayList<>();
            A4Solution tableSource = reread(sw.toString(), sol);
            for (int i = 0; i < sol.getTraceLength(); i++) {
                texts.add(sol.toString(i));
                try {
                    tables.add(tableSource.format(i));
                } catch (LinkageError e) {
                    tables.add(""); // older Alloy jars
                }
            }
            result.put("texts", texts);
            result.put("tables", tables);
        } else {
            Pair<Set<Pos>,Set<Pos>> core = sol.highLevelCore();
            List<Object> a = new ArrayList<>(), b = new ArrayList<>();
            if (core != null) {
                for (Pos p : core.a)
                    a.add(pos(p));
                for (Pos p : core.b)
                    b.add(pos(p));
            }
            Map<String,Object> c = new LinkedHashMap<>();
            c.put("primary", a);
            c.put("secondary", b);
            result.put("core", c);
            result.put("coreAvailable", options != null && options.solver.prover());
        }
        return result;
    }

    /** Whether a trace has static parts, so that "New Config" can give something new. */
    private static boolean hasConfigs(A4Solution sol) {
        try {
            return sol.hasConfigs();
        } catch (LinkageError e) {
            return true; // older Alloy jars
        }
    }

    private static Map<String,Object> describeCommand(Command c) {
        Map<String,Object> m = new LinkedHashMap<>();
        if (c == null)
            return m;
        m.put("label", c.label);
        m.put("check", c.check);
        m.put("text", c.toString());
        m.put("expects", c.expects);
        m.put("pos", pos(c.pos));
        return m;
    }

    private static Map<String,Object> pos(Pos p) {
        if (p == null || p == Pos.UNKNOWN)
            return null;
        Map<String,Object> m = new LinkedHashMap<>();
        m.put("file", p.filename);
        m.put("line", p.y);
        m.put("col", p.x);
        m.put("line2", p.y2);
        m.put("col2", p.x2);
        return m;
    }

    private static A4Options options(Map<String,Object> o, String file) {
        A4Options opt = new A4Options();
        String solverId = Json.str(o, "solver", "sat4j");
        SATFactory solver = SATFactory.find(solverId).orElse(null);
        if (solver == null)
            throw new IllegalArgumentException("Unknown solver '" + solverId + "'.");
        if (!safePresent(solver))
            throw new IllegalArgumentException("The solver '" + solverId + "' is not available with this Alloy jar on this platform. Pick another solver in the Alloy settings.");
        opt.solver = solver;
        opt.symmetry = (int) Json.num(o, "symmetry", opt.symmetry);
        opt.skolemDepth = (int) Json.num(o, "skolemDepth", opt.skolemDepth);
        opt.unrolls = (int) Json.num(o, "unrolls", opt.unrolls);
        opt.noOverflow = Json.bool(o, "noOverflow", opt.noOverflow);
        opt.inferPartialInstance = Json.bool(o, "inferPartialInstance", opt.inferPartialInstance);
        opt.coreMinimization = (int) Json.num(o, "coreMinimization", opt.coreMinimization);
        opt.coreGranularity = (int) Json.num(o, "coreGranularity", opt.coreGranularity);
        opt.decompose_mode = (int) Json.num(o, "decompose", opt.decompose_mode);
        opt.decompose_threads = (int) Json.num(o, "decomposeThreads", opt.decompose_threads);
        opt.recordKodkod = Json.bool(o, "recordKodkod", false);
        // Forward slashes: Alloy names electrod's temporary files from the part after the last '/'
        // (A4Solution), so a Windows path with backslashes makes an invalid file name.
        opt.originalFilename = file == null ? "" : Util.canon(file).replace('\\', '/');
        return opt;
    }

    private void log(String text) {
        Map<String,Object> params = new LinkedHashMap<>();
        params.put("text", text);
        Map<String,Object> m = new LinkedHashMap<>();
        m.put("method", "log");
        m.put("params", params);
        send(m);
    }

    private void respond(Object id, Object result) {
        Map<String,Object> m = new LinkedHashMap<>();
        m.put("id", id);
        m.put("result", result);
        send(m);
    }

    private void respondError(Object id, String message, Pos p, String kind) {
        Map<String,Object> e = new LinkedHashMap<>();
        e.put("message", message == null ? "Unknown error" : message.trim());
        e.put("kind", kind);
        e.put("pos", pos(p));
        Map<String,Object> m = new LinkedHashMap<>();
        m.put("id", id);
        m.put("error", e);
        send(m);
    }

    private synchronized void send(Object message) {
        out.print(Json.write(message));
        out.print('\n');
        out.flush();
    }

    /** Streams the Analyzer's progress messages and collects warnings. */
    private final class Reporter extends A4Reporter {

        private final List<Object> warnings;
        /** The file written by a transformer solver (CNF, KK, electrod.elo), if any. */
        String                     output;
        /** Top-level formulas in the unsat core before and after minimization; -1 if not minimized. */
        int                        coreBefore = -1, coreAfter = -1;

        Reporter(List<Object> warnings) {
            this.warnings = warnings;
        }

        @Override
        public void resultCNF(String filename) {
            output = filename;
            log("   File written to " + filename);
        }

        @Override
        public void warning(ErrorWarning msg) {
            Map<String,Object> w = new LinkedHashMap<>();
            w.put("message", msg.msg == null ? "" : msg.msg.trim());
            w.put("pos", pos(msg.pos));
            warnings.add(w);
        }

        @Override
        public void translate(String solver, int bitwidth, int maxseq, int mintrace, int maxtrace, int skolemDepth, int symmetry, String strat) {
            StringBuilder sb = new StringBuilder("   Solver=").append(solver).append(" Bitwidth=").append(bitwidth).append(" MaxSeq=").append(maxseq);
            if (maxtrace > 0)
                sb.append(" Steps=").append(mintrace).append("..").append(maxtrace);
            sb.append(" SkolemDepth=").append(skolemDepth).append(" Symmetry=").append(symmetry > 0 ? String.valueOf(symmetry) : "OFF");
            if (strat != null && !strat.isEmpty())
                sb.append(" Mode=").append(strat);
            log(sb.toString());
        }

        @Override
        public void solve(int plength, int primaryVars, int totalVars, int clauses) {
            log("   " + totalVars + " vars. " + primaryVars + " primary vars. " + clauses + " clauses.");
        }

        @Override
        public void minimizing(Object cmd, int before) {
            log("   Minimizing the unsat core of " + before + " entries...");
        }

        @Override
        public void minimized(Object cmd, int before, int after) {
            coreBefore = before;
            coreAfter = after;
            log("   The unsat core was minimized from " + before + " to " + after + " entries.");
        }
    }

    // ------------------------------------------------------------------ JSON

    /** A small JSON reader/writer, so the bridge does not depend on a JSON library in the Alloy jar. */
    static final class Json {

        private final String s;
        private int          i;

        private Json(String s) {
            this.s = s;
        }

        static Object parse(String text) {
            Json p = new Json(text);
            Object v = p.value();
            p.ws();
            if (p.i != p.s.length())
                throw new IllegalArgumentException("Trailing characters in JSON at " + p.i);
            return v;
        }

        @SuppressWarnings("unchecked" )
        static Map<String,Object> asObject(Object o) {
            if (!(o instanceof Map))
                throw new IllegalArgumentException("Expected a JSON object");
            return (Map<String,Object>) o;
        }

        static String str(Map<String,Object> m, String key, String def) {
            Object v = m.get(key);
            return v == null ? def : String.valueOf(v);
        }

        static double num(Map<String,Object> m, String key, double def) {
            Object v = m.get(key);
            return v instanceof Number ? ((Number) v).doubleValue() : def;
        }

        static boolean bool(Map<String,Object> m, String key, boolean def) {
            Object v = m.get(key);
            return v instanceof Boolean ? (Boolean) v : def;
        }

        private void ws() {
            while (i < s.length() && Character.isWhitespace(s.charAt(i)))
                i++;
        }

        private Object value() {
            ws();
            if (i >= s.length())
                throw new IllegalArgumentException("Unexpected end of JSON");
            char c = s.charAt(i);
            switch (c) {
                case '{' :
                    return object();
                case '[' :
                    return array();
                case '"' :
                    return string();
                case 't' :
                    expect("true");
                    return Boolean.TRUE;
                case 'f' :
                    expect("false");
                    return Boolean.FALSE;
                case 'n' :
                    expect("null");
                    return null;
                default :
                    return number();
            }
        }

        private void expect(String word) {
            if (!s.startsWith(word, i))
                throw new IllegalArgumentException("Invalid JSON at " + i);
            i += word.length();
        }

        private Map<String,Object> object() {
            Map<String,Object> m = new LinkedHashMap<>();
            i++;
            ws();
            if (s.charAt(i) == '}') {
                i++;
                return m;
            }
            while (true) {
                ws();
                String key = string();
                ws();
                if (s.charAt(i++) != ':')
                    throw new IllegalArgumentException("Expected ':' at " + (i - 1));
                m.put(key, value());
                ws();
                char c = s.charAt(i++);
                if (c == '}')
                    return m;
                if (c != ',')
                    throw new IllegalArgumentException("Expected ',' or '}' at " + (i - 1));
            }
        }

        private List<Object> array() {
            List<Object> l = new ArrayList<>();
            i++;
            ws();
            if (s.charAt(i) == ']') {
                i++;
                return l;
            }
            while (true) {
                l.add(value());
                ws();
                char c = s.charAt(i++);
                if (c == ']')
                    return l;
                if (c != ',')
                    throw new IllegalArgumentException("Expected ',' or ']' at " + (i - 1));
            }
        }

        private String string() {
            if (s.charAt(i) != '"')
                throw new IllegalArgumentException("Expected a string at " + i);
            i++;
            StringBuilder sb = new StringBuilder();
            while (true) {
                char c = s.charAt(i++);
                if (c == '"')
                    return sb.toString();
                if (c != '\\') {
                    sb.append(c);
                    continue;
                }
                char e = s.charAt(i++);
                switch (e) {
                    case 'n' :
                        sb.append('\n');
                        break;
                    case 't' :
                        sb.append('\t');
                        break;
                    case 'r' :
                        sb.append('\r');
                        break;
                    case 'b' :
                        sb.append('\b');
                        break;
                    case 'f' :
                        sb.append('\f');
                        break;
                    case 'u' :
                        sb.append((char) Integer.parseInt(s.substring(i, i + 4), 16));
                        i += 4;
                        break;
                    default :
                        sb.append(e);
                }
            }
        }

        private Number number() {
            int start = i;
            while (i < s.length() && "+-0123456789.eE".indexOf(s.charAt(i)) >= 0)
                i++;
            if (start == i)
                throw new IllegalArgumentException("Invalid JSON at " + i);
            String t = s.substring(start, i);
            if (t.contains(".") || t.contains("e") || t.contains("E"))
                return Double.parseDouble(t);
            return Long.parseLong(t);
        }

        static String write(Object o) {
            StringBuilder sb = new StringBuilder();
            write(sb, o);
            return sb.toString();
        }

        private static void write(StringBuilder sb, Object o) {
            if (o == null) {
                sb.append("null");
            } else if (o instanceof String) {
                quote(sb, (String) o);
            } else if (o instanceof Boolean || o instanceof Integer || o instanceof Long) {
                sb.append(o);
            } else if (o instanceof Number) {
                double d = ((Number) o).doubleValue();
                sb.append(Double.isFinite(d) ? String.valueOf(o) : "null");
            } else if (o instanceof Map) {
                sb.append('{');
                boolean first = true;
                for (Map.Entry< ? , ? > e : ((Map< ? , ? >) o).entrySet()) {
                    if (!first)
                        sb.append(',');
                    first = false;
                    quote(sb, String.valueOf(e.getKey()));
                    sb.append(':');
                    write(sb, e.getValue());
                }
                sb.append('}');
            } else if (o instanceof Iterable) {
                sb.append('[');
                boolean first = true;
                for (Object v : (Iterable< ? >) o) {
                    if (!first)
                        sb.append(',');
                    first = false;
                    write(sb, v);
                }
                sb.append(']');
            } else {
                quote(sb, String.valueOf(o));
            }
        }

        private static void quote(StringBuilder sb, String s) {
            sb.append('"');
            for (int k = 0; k < s.length(); k++) {
                char c = s.charAt(k);
                switch (c) {
                    case '"' :
                        sb.append("\\\"");
                        break;
                    case '\\' :
                        sb.append("\\\\");
                        break;
                    case '\n' :
                        sb.append("\\n");
                        break;
                    case '\r' :
                        sb.append("\\r");
                        break;
                    case '\t' :
                        sb.append("\\t");
                        break;
                    default :
                        if (c < 0x20)
                            sb.append(String.format("\\u%04x", (int) c));
                        else
                            sb.append(c);
                }
            }
            sb.append('"');
        }
    }
}

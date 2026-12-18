import edu.mit.csail.sdg.alloy4.A4Reporter;
import edu.mit.csail.sdg.alloy4.Err;
import edu.mit.csail.sdg.alloy4.ErrorFatal;
import edu.mit.csail.sdg.alloy4.ErrorWarning;
import edu.mit.csail.sdg.alloy4.Pos;
import edu.mit.csail.sdg.parser.CompUtil;

import java.io.BufferedReader;
import java.io.IOException;
import java.io.InputStreamReader;
import java.io.PrintStream;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Base64;
import java.util.List;

class AlloySyntaxCheck {
    public static void main(String[] args) throws IOException {
        boolean validate = args.length > 0 && args[0].equals("--validate");
        // Keep parser logging off the line-oriented protocol stream.
        PrintStream results = System.out;
        System.setOut(System.err);
        try (var input = new BufferedReader(new InputStreamReader(System.in, StandardCharsets.UTF_8))) {
            String encodedPath;
            while ((encodedPath = input.readLine()) != null) {
                String path = new String(Base64.getDecoder().decode(encodedPath), StandardCharsets.UTF_8);
                Result syntax = check(path, false);
                String validation = validate && syntax.status().equals("accepted")
                        ? check(path, true).encode() : "skipped";
                results.println(syntax.encode() + "|" + validation);
            }
        }
    }

    private static Result check(String path, boolean validate) {
        long start = System.nanoTime();
        List<String> diagnostics = new ArrayList<>();
        String status = "accepted";
        try {
            if (validate) {
                var reporter = new A4Reporter() {
                    @Override public void warning(ErrorWarning warning) {
                        diagnostics.add(diagnostic(warning, "warning"));
                    }
                };
                CompUtil.parseEverything_fromFile(reporter, null, path);
            } else {
                CompUtil.parseOneModule_fromFile(path);
            }
        } catch (Err error) {
            status = error instanceof ErrorFatal ? "error" : "rejected";
            diagnostics.add(diagnostic(error, "error"));
        }
        return new Result(status, (System.nanoTime() - start) / 1_000_000.0, diagnostics);
    }

    private static String diagnostic(Err error, String severity) {
        Pos pos = error.pos;
        String line = pos == Pos.UNKNOWN ? "0" : Integer.toString(pos.y);
        String column = pos == Pos.UNKNOWN ? "0" : Integer.toString(pos.x);
        String message = error.getCause() == null ? error.msg : error.msg + "\n" + error.getCause();
        return String.join("\t", severity, error.getClass().getSimpleName(), encode(pos.filename), line, column, encode(message));
    }

    private static String encode(String text) {
        return Base64.getEncoder().encodeToString(text.getBytes(StandardCharsets.UTF_8));
    }

    private record Result(String status, double milliseconds, List<String> diagnostics) {
        String encode() {
            String header = status + "\t" + milliseconds;
            return diagnostics.isEmpty() ? header : header + "\t" + String.join("\t", diagnostics);
        }
    }
}

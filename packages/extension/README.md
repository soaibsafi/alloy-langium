# Alloy for VS Code

> [!WARNING]
> This is an experimental extension for Alloy 6. It is not affiliated with the Alloy project or its maintainers. The extension is functional, but some features are still being developed and may not work as expected.
> There is another VS Code extension with LSP support for Alloy 6. You can find it at [https://marketplace.visualstudio.com/items?itemName=ArashSahebolamri.alloy](https://marketplace.visualstudio.com/items?itemName=ArashSahebolamri.alloy).

Language support for [Alloy 6](https://alloytools.org/), plus the Alloy Analyzer and Visualizer inside VS Code.

- **Editing**: diagnostics, Alloy's type checker, completion, hover with types, go to definition, references, outline, semantic highlighting, signature help and quick fixes. This works without Java.
- **Analyzer**: run and check commands from code lenses, the editor toolbar, or the command palette. Results and Alloy's own errors appear in the editor, and unsat cores are highlighted when the solver supports them.
- **Visualizer**: instances and counterexamples as graphs, with Alloy's layout, themes, Magic Layout and projection. Tree, table and text views. Temporal traces with state navigation.
- **Exploring**: New solution; for temporal models, New Config, New Trace, New Init and New Fork. An evaluator for expressions in the current instance and state.

## Requirements

- **Java 17 or newer**, found through `alloy.javaPath`, `JAVA_HOME`, or `java` on the PATH.
- **The Alloy Analyzer jar** (`org.alloytools.alloy.dist.jar`, Alloy 6). The extension does not include Alloy. The first time you execute a command, you are asked to either:
  - **download** the official Alloy 6.2.0 release from GitHub. The extension stores it in its own storage folder and checks its SHA-256 checksum. Or
  - **select** a jar you already have. This sets `alloy.jarPath`.

You can do either later with **Alloy: Download Alloy Analyzer Jar** and **Alloy: Select Alloy Analyzer Jar…**.

## Running commands

| | |
|---|---|
| Code lens **Execute / Check** above a `run` or `check` | executes that command |
| ▶ in the editor toolbar, `Ctrl+Shift+A E` | executes the command at or above the cursor |
| `Ctrl+Shift+A L`, **Alloy: Execute Latest Command** | executes the last executed command again, even after editing |
| `Ctrl+Shift+A A` | executes all commands |
| `Ctrl+Shift+A C` | picks a command to execute |
| `Ctrl+Shift+A V` | shows the latest instance |
| `Ctrl+Shift+A M`, **Alloy: Show Metamodel** | shows the model's sigs and fields as a graph |
| **Alloy: Show Results (Output)** | shows the results in the **Alloy Analyzer** output channel |
| ⏹ in the editor toolbar | stops the analysis, including the model checkers electrod starts |

The analysis uses the text in your editors, including unsaved changes. A model without commands gets Alloy's default command (`run {}` with the default scope). The editor toolbar's **…** menu also has Execute Latest, Execute All, Show Metamodel and Show Results.

Results appear in the **Alloy Analyzer** output channel, worded as in the Alloy Analyzer's message pane: `Executing "…"`, the solver's statistics, then the outcome. By default the output channel opens only when a command ends without opening the visualizer (no instance, an error, a file written); `alloy.analyzer.revealOutput` changes that.

- When a command finds an instance or counterexample, the visualizer opens with it right away (turn this off with `alloy.analyzer.autoVisualize`). With Execute All, it shows the last one found.
- An unsatisfiable command's unsat core is highlighted in the editor.
- Errors and warnings are shown in the editor and the Problems panel; in the output, their `file:line:column` is a link.

## Options

The Analyzer's options are under **Settings › Extensions › Alloy › Analyzer Options** (`alloy.analyzer.*`):

- SAT solver
- symmetry breaking
- skolem depth
- recursion depth
- overflow prevention
- partial instance inference
- unsat core minimization and granularity
- decomposition strategy
- allowing warnings
- implicit `this`
- memory and stack size

**Alloy: Select SAT Solver…** lists the solvers your Alloy jar provides on your platform. With the official 6.2.0 jar:

- `sat4j` works everywhere.
- `minisat` and `glucose` are included for Windows, Linux and macOS.
- `minisat.prover`, the solver needed for unsat cores, is included for Linux and macOS only.
- `CNF`, `KK` and `electrod.elo` don't solve: they write the problem to a file (CNF for an external SAT solver, Kodkod or Electrod input). The output shows the path of that file.

As in the Alloy Analyzer, *infer partial instance* is off by default.

## The visualizer

It opens when a command finds an instance; **Alloy: Show Latest Instance** opens it again.

- **Graph**: Alloy's visualizer, ported to the web. Drag nodes, pan, and zoom. Right-click for quick theme options and export as SVG, PNG (at a chosen resolution) or DOT (Graphviz). **Theme** opens the theme editor: **Load…**, **Save** and **Save As…** `.thm` files; loading asks to save unsaved changes first.
- **Tree / Table / Text**: other views of the same instance. Table shows Alloy's own tables and Text Alloy's text, for the current state. Both can show two states side by side.
- **States** of a trace: ← / → (buttons or keys) and the trace overview, in every view.
- **Next**, **New Config / New Trace / New Init / New Fork**: ask the solver for another instance. Only the most recent result can be explored, as in the Alloy Analyzer.
- **Previous** goes back to the solutions found before, without solving again; **Next** then goes forward through them. Shortcuts while the panel has focus: `Ctrl+N`, `Ctrl+Shift+C` (Alloy's Ctrl+C would break copying), `Ctrl+T`, `Ctrl+I`, `Ctrl+F`.
- **Save XML…** saves the instance as Alloy XML, which the Alloy Analyzer's visualizer can open.
- **Evaluator**: evaluates expressions and formulas in the instance, in the current state for temporal models. Atoms such as `Node$0` can be named directly. Sets and relations are shown as tables.
- **Metamodel**: the **Metamodel** button (or **Alloy: Show Metamodel**) draws one node per sig with `extends` / `in` edges and the fields between sigs. **‹ Instance** goes back to the instance, which can still be explored.

Themes are remembered per model.

## Settings

| Setting | |
|---|---|
| `alloy.jarPath` | Alloy jar to use; empty means the downloaded one |
| `alloy.javaPath` | Java executable or JDK folder |
| `alloy.codeLens` | show Execute/Check code lenses |
| `alloy.analyzer.*` | Analyzer options (see above) |
| `alloy.analyzer.autoVisualize` | show an instance in the visualizer as soon as it is found (on by default) |
| `alloy.analyzer.revealOutput` | when to show the output channel: `always`, `noInstance` (default) or `never` |
| `alloy.analyzer.showJavaLog` | copy Alloy's Java log to the output channel |

## License

MIT. The visualizer is a TypeScript port of Alloy's `alloy4viz` and `alloy4graph`; see `ThirdPartyNotices.txt`. Alloy itself is not included.

# Roadmap

Proposed work and known issues, for maintainers and contributors. What has already shipped is in
[CHANGELOG.md](CHANGELOG.md).

When an item is done, delete it here and add it to the changelog's **Unreleased** section. When a new idea or
limitation comes up, add it here with enough context that someone else could pick it up.

## Planned

### OpenQASM reader

The reader in `src/code/languages/qasm/` accepts OpenQASM 2 and 3 as Qiskit, Cirq, PennyLane and pytket write it.
`test/code/generate_openqasm_fixtures.py` regenerates the exporter fixtures its tests compare against.

- **Amazon Braket's gate names.** Braket writes OpenQASM 3 with its own built-in gates (`cnot`, `ccnot`, `phaseshift`,
  `cphaseshift`, `zz`, `iswap`, ...) and no include, so the reader rejects them as unknown gates. Supporting them means
  a table of their exact matrices, checked against the Braket simulator, and fixtures from `Circuit.to_ir`.
- **Fractional powers of multi-qubit gates.** `pow(0.5) @ swap` is rejected because `Matrix.eigenDecomposition` only
  handles 2x2 matrices.
- **Defined standard gates on more than 4 qubits** (e.g. Qiskit's `mcx` with 4 controls) aren't recognized as the
  standard gate, because that computes their full unitary. They are shown as a box, or expanded when used on qubits out
  of order.
- **pytket's `header="hqslib1"` output** includes `hqslib1.inc`, which the reader rejects. Its gates would need a table
  like Braket's.
- **Reading a measured value after the qubit changes.** A condition on a measurement is a control on the measured qubit,
  so the reader rejects a condition when a gate changed the qubit since it was measured. Copying the qubit before the
  change (a CNOT onto a spare wire) would make it work, at the cost of a wire.
- **Deeply nested definitions are slow.** Gates defined in terms of other defined gates become nested custom gates, and
  `CircuitDefinition`'s handling of those grows with the nesting: 13 levels of `gate g1 a { g0 a; g0 a; }` take about
  2 s to read. Deeper ones exceed the 10,000-gate limit and are rejected quickly.
- **Line numbers of multi-line statements** point at the statement's first line, not at the part that's wrong.
- **Lenient reading:** `if` inside gate definitions and redefining a gate of `stdgates.inc` are accepted, although the
  specification forbids them.
- **`input` parameters** are rejected. Mapping one of them to the time variable `t` would animate a parameterized circuit.
- **Integer division.** In OpenQASM 3, `/` between two integers divides as integers, but the reader always divides
  exactly. QubitBoard's own QASM relies on it (`p(pi*(1/4))`), and it's what people mean in angles.

### Features from Quirk-E

[Quirk-E](https://quirk-e.dev) ([source](https://github.com/DEQSE-Project/Quirk-E), Apache 2.0) is another fork of
Quirk. Its dark mode, Slicer gate and example circuits are already in QubitBoard. These four are planned next, each
meant to be one session's work. Quirk-E's code is a reference for behavior; QubitBoard's versions must also follow
`AGENTS.md` (palette colors, TypeScript, tests first) and keep the app one self-contained page that works offline.

#### Download an image of the circuit

- **Goal:** a "Download" menu next to Export with PNG, JPEG, WebP, SVG and PDF, for putting circuits in slides,
  posts and videos.
- **Quirk-E:** `src/ui/imageExports.js` draws the circuit area to an offscreen canvas, crops it to the gates, and saves
  it with `toDataURL`. Its "SVG" is that PNG wrapped in an `<svg>`, not vector graphics, and its PDF uses jsPDF from a
  CDN.
- **For QubitBoard:** crop to the circuit's used columns and wires, at 2x scale. A real SVG would need a `Painter` that
  records drawing calls instead of rasterizing. That's a stretch goal, so the first version can wrap a PNG as Quirk-E
  does. PDF needs a library bundled into the page, not loaded from a CDN, or can be left out in favor of the browser's
  print to PDF.
- **Tests:** the crop rectangle for sample circuits; that each format produces a non-empty file of the right type.

#### Step-by-step inspector

- **Goal:** step through a circuit column by column (first, previous, play/pause, next, last), with the displays
  showing the state after each step. This is the teaching feature the tutorials need most.
- **Quirk-E:** `src/ui/stepBystepInspector.js` (110 lines) shows the circuit truncated to its first N columns
  (`circuitDefinition.withColumns(...)`) and moves N with the buttons or a timer.
- **For QubitBoard:** keep the full circuit drawn, grey out the columns after the current step, and simulate only up to
  it. Code panel: highlight the line of the current column. Open questions: how it interacts with time-dependent gates
  and with editing while stepping (probably leave step mode on any edit).
- **Tests:** the state after step k equals the state of the circuit cut after column k; the controls' enabled states at
  the first and last step.

#### Import from other formats

- **Goal:** read circuits from formats other than OpenQASM.
- **Quirk-E:** imports OpenQASM 2.0, Quil 2.0, Qiskit Qobj and IonQ JSON with the `quantum-circuit` npm library (MIT,
  version 0.9.251, about 14 MB unpacked), then converts to circuit JSON with its `exportQuirk()`.
- **For QubitBoard:** OpenQASM 2 and 3 are already read by the code panel's own reader, which covers far more than
  `quantum-circuit`. Add the others as code panel languages that read only (`CodeLanguage` with `parse` and no real
  `emit`), starting with Quil, since pyQuil and Rigetti write it; IonQ JSON and Qobj are small JSON formats. Writing
  small readers is better than bundling `quantum-circuit`, which would multiply the page's size.
- **Tests:** fixtures from the real tools, compared by final state, like `test/code/OpenQasmFixtures.ts`.

#### Export to other formats

- **Goal:** write the circuit as code for other tools.
- **Quirk-E:** exports to OpenQASM 2.0, Qiskit, pyQuil, Quil, Cirq, QuEST, Q#, Qobj, TensorFlow Quantum and Braket
  through `quantum-circuit`, but only for half-, quarter- and eighth-turn gates with at most one control, swap and
  Toffoli.
- **For QubitBoard:** the code panel already writes OpenQASM 3 exactly, global phase included. Most tools read
  OpenQASM (`qiskit.qasm3.loads`, Cirq's `circuit_from_qasm`, Braket's `Circuit.from_ir`), so first add an
  OpenQASM 2 writer, for tools that only read version 2. Writers for Qiskit or Quil only if users ask, following the
  "exactness over coverage" decision: a gate is written only when its matrix is identical, and the rest stays on
  `@qb` comment lines.
- **Tests:** round trips through the new writer and the reader, and fixtures checked by the target tool where one is
  installable.

#### Smaller items

- **Right-click menu on a gate** with Duplicate and Delete, as in Quirk-E's `src/ui/ContextMenu.js`.
- **The reader could read `barrier` as a Slicer** (and the writer write a Slicer as `barrier`), since both mean "a
  boundary between steps". Today `barrier` only starts a new column.

### Notebook package

A Python package that takes a Qiskit or Cirq circuit object, exports it with the library's own QASM exporter
(decomposing first when the exporter rejects an operation), and shows the bundled QubitBoard page in an iframe. The page
needs a way to open a circuit given as OpenQASM, for example from the URL.

### Documentation

- Retake `doc/images/code-panel.png`: it shows the QubitBoard language as the default.
- **Move VitePress to a stable release.** `vitepress` is pinned to `2.0.0-alpha.20`, because the latest stable version
  (1.6.4) depends on a Vite and an esbuild that `npm audit` reports. Move to 2.0 once it is released.
- **Developer documentation on the site.** Building, the TypeScript migration and deployment are still described in
  `README.md` and `AGENTS.md` only.

### Simulator

- **More than 16 qubits: measure on a real GPU first.** See the 2026-10-18 decision below for the software-rendering
  numbers. With `Config.MAX_WIRE_COUNT` set to 20, every unit test passes except `QubitBoardDsl parse_errors`, which
  expects `q16` to be out of range, but no test uses a circuit wider than 16 wires. What raising it involves:
  - The constant is unrolled into shader loops (`CircuitShaders.js` and the arithmetic gates) that always run
    `MAX_WIRE_COUNT` times, so raising it slows every circuit. Giving the loops a `break` at the circuit's real wire
    count would avoid that.
  - Shader index arithmetic uses floats, so it is exact up to 2^24 amplitudes, and the measurement masks are 32-bit
    integers.
  - Older QubitBoard versions and Quirk open a wider circuit with 16 wires and silently drop the gates on the others.
  - Add perf goals for the wider circuits next to the 16-qubit ones in `test_perf/`.

### Tooling

- **Replace or remove karma.** It is deprecated, and its dependencies (`braces`, through `chokidar`) are the three
  findings `npm audit` still reports. Only `npm run test-chrome`, `test-firefox` and `test-perf-chrome` use it. CI runs
  the tests with Puppeteer, and `out/test.html` can be opened in any browser.
- **Source map for the production build.** Only debug and test builds have one, inline. The deployed page would need
  it as a separate file published next to `index.html`.

## Known issues

- `npm run screenshot-gates` takes its pictures in a 1500-pixel-wide window, but the single toolbox is wider, so the
  gates of the last groups come out blank. The Slicer's picture was taken with the window widened to 5000 pixels. The
  script should scroll the toolbox, or size the window to the toolbox's `desiredWidth()`.
- `npm run screenshot-gates` fails with `ERR_NO_TYPESCRIPT` on Node builds compiled without TypeScript support, such
  as Ubuntu's `nodejs` 22.22. It runs `PuppeteerScreenshotGates.mts` with `--experimental-strip-types`. Writing it as
  `.mjs`, like `PuppeteerCheckApp.mjs`, would remove the dependency.

- `sqrt` of a negated real number picks the lower branch: the formula `sqrt -4` gives -2i, not 2i. Negating a real
  number leaves it with an imaginary part of -0, which the square root reads as an angle of -180°.

## Not possible in any external language

Displays, postselection, initial states, detect-and-reset gates and the discrete-time gates (`X^⌈t⌉`, counting,
`<<t`) have no equivalent in Cirq, Qiskit, CUDA-Q or OpenQASM. They will stay on `@qb` comment lines, which is why the
QubitBoard language is kept.

## Decisions

- **2026-10-02: Cirq is the default code language.** Cirq, Qiskit, CUDA-Q and OpenQASM 3 were compared against the gate
  set. Cirq was the only one covering fractional powers, time-dependent gates, custom matrices, QFT and columns
  (`cirq.Moment`). CUDA-Q has no fractional powers, QFT or arithmetic, and was not pursued. Superseded on 2026-10-29,
  when the Cirq language was removed.
- **2026-10-03: Formulas use standard (Python) precedence** instead of translating around the difference. See the
  changelog for what this changes in old links.
- **2026-10-12: Qiskit is not planned for now.** It is the most widely used framework, but a poor match for the gate
  set: fractional powers become opaque unitaries, and there are no columns. Qiskit code reaches QubitBoard as OpenQASM
  instead (see 2026-10-29).
- **2026-10-18: The qubit limit stays at 16 until it is measured on a GPU.** In headless Chromium's software renderer
  (SwiftShader), one simulation of a QFT circuit like the `test_perf` ones took about 0.6 s at 16 qubits, 1.4 s at 18
  and 6.2 s at 20, against the 75 ms goal at 16 qubits. Painting took 0.1-0.3 s. Raising the limit to 20 made the
  16-qubit perf tests about 10-20% slower. Mesa's llvmpipe, a faster software renderer, took 50 ms at 16 qubits,
  0.2 s at 18 and 0.9 s at 20, and the limit of 20 cost it only about 2.5% at 16 qubits. A GPU could change the
  picture, but none was available to measure.
- **2026-10-18: WebGL2 is used when the browser has it,** with WebGL1 as the fallback and `?webgl=1` to force it. The
  perf tests ran as fast on either version, and the unit tests run on both.
- **2026-10-29: Code reaches QubitBoard as OpenQASM.** The goal is reading code into a circuit, not writing circuits
  as code. Qiskit, Cirq, Amazon Braket, PennyLane and pytket can all write OpenQASM 2 or 3, so one complete OpenQASM
  reader covers them all, instead of a hand-written reader per language. Other languages are converted by their own
  exporters. Converting loses some structure (composite gates can arrive expanded, matrices as `u` gates, global phase
  dropped) but not what the circuit does.
- **2026-10-29: The Cirq language is removed, and OpenQASM 3 is the default.** It only read a flat subset of Cirq's
  Python (no loops or functions), so pasting real Cirq code rarely worked, while `cirq.qasm(circuit)` exports anything
  Cirq can build. Keeping a second exact translation of every gate wasn't worth it.
- **2026-10-29: No Python in the browser.** Running the libraries' own exporters in the page with Pyodide was measured
  under Node with Pyodide 314.0.7. Qiskit 2.6.1 has no WebAssembly build, so it doesn't load at all. Cirq 1.7.0 loads,
  but needs about 50 MB of downloads (against a 424 kB app) and took about a minute to first export a circuit. Python
  support goes into the notebook package instead, where the libraries are already installed.
- **2026-10-29: Pasted OpenQASM is packed into columns,** like other circuit drawers, because exporters write one gate
  per line. Code QubitBoard wrote keeps one line per column, so that running it unedited never moves gates. Gates
  defined in the program are shown as boxes named after them.
- **2026-11-05: No probability histogram for now.** Quirk-E shows one under the circuit. It was left out to avoid a big
  change to the page's layout; the Chance and amplitude displays show the same information inside the circuit.
- **2026-11-05: Dark mode works as in Quirk-E.** The first dark mode recolored everything, gates included. Now only the
  circuit and toolbox backgrounds and the buttons change, so a circuit looks the same in both themes. Quirk-E's other
  coloring schemes (multi-colored, yellow, greyscale gates) were not taken.
- **Exactness over coverage.** A gate is written in an external language only when the matrices are identical,
  including global phase, and the line reads back as the same column. Otherwise it stays a `@qb` comment.

# OpenQASM 3

OpenQASM is the standard text format for quantum circuits, used by Qiskit and many other tools.
Choosing **OpenQASM 3** in the [code panel](index.md) writes the circuit as QASM, and you can also paste in QASM (OpenQASM 2 works too) and run it.

## How gates are written

When writing a circuit as QASM, QubitBoard only uses a QASM gate when it matches QubitBoard's gate *exactly*, including global phase, since that matters once a gate is controlled (see [Gate powers](../reference/conventions.md#gate-powers)):

| QubitBoard | OpenQASM |
|------------|----------|
| H, X, Y, Z | `h`, `x`, `y`, `z` |
| Z^½, Z^-½, Z^¼, Z^-¼ (S, S⁻¹, T, T⁻¹) | `s`, `sdg`, `t`, `tdg` |
| X^½, X^-½ | `sx`, `inv @ sx` |
| Rx, Ry, Rz formula gates with a constant angle | `rx(θ)`, `ry(θ)`, `rz(θ)` |
| Z^f(t) formula gate with a constant exponent | `p(θ)` |
| Swap | `swap` |
| Controls and anti-controls | `cx`, `ccx`, `cz`, ..., or `ctrl @` and `negctrl @` |
| Measurement | `measure` |

## QubitBoard-only gates

Everything else (displays, arithmetic, postselection, X/Y-axis controls, time-varying gates, and so on) is written on a `// @qb` comment line in [the QubitBoard language](qubitboard-language.md), e.g. `// @qb Chance2 q[0]`.
Other QASM tools ignore these lines, but QubitBoard reads them back, so nothing is lost when you run the code.

## Reading QASM

Paste OpenQASM 2 or 3 into the panel and press **Run** to see it as a circuit.
QubitBoard reads QASM as Qiskit, Cirq, PennyLane, pytket and other tools write it, so this is also the way to bring in a circuit from another language: export it as QASM first, for example with

| Tool | Export |
|------|--------|
| Qiskit | `qiskit.qasm3.dumps(circuit)` or `qiskit.qasm2.dumps(circuit)` |
| Cirq | `cirq.qasm(circuit)` |
| PennyLane | `qml.to_openqasm(qnode)()` |
| pytket | `pytket.qasm.circuit_to_qasm_str(circuit)` |

### What QubitBoard understands

- **Qubits:** `qubit[n] q;`, `qubit q;` and `qreg q[n];`, several registers, and physical qubits like `$0`.
  If you leave out the declaration, a register called `q` is assumed.
- **Gates:** the built-in `U`, `CX` and `gphase`, every gate in OpenQASM 3's `stdgates.inc`, and the gates of Qiskit's `qelib1.inc`, such as `u`, `u2`, `u3`, `cu3`, `csx`, `sxdg`, `c3x`, `c4x`, `rxx` and `rzz`.
- **Modifiers:** `ctrl @`, `negctrl @`, `inv @` and `pow(k) @`, including counts like `ctrl(2) @`.
  Fractional powers only work on single-qubit gates.
- **Gate definitions** (`gate name(params) a, b { ... }`). As in the specification, a definition (and a subroutine)
  only sees its own arguments and global constants.
- **Classical code**, which runs while QubitBoard reads the program: `int`, `uint`, `float`, `angle`, `bool` and `const` variables, assignments like `+=`, `for` and `while` loops, `if`/`else`, `switch`, `break` and `continue`, subroutines (`def`), `let`, and register slices like `q[1:3]`, `q[{0, 2}]`, `q[-1]` and `a ++ b`.
  `/` always divides exactly, even between two integers.
- **Angles** using `pi`/`π`, `tau`/`τ`, `euler`, numbers, the arithmetic operators and functions like `sin`, `arccos`, `sqrt` and `floor`.
- **Measurement:** `measure q[0];`, `c[0] = measure q[0];`, `bit b = measure q[0];` and `measure q[0] -> c[0];`, and whole registers like `measure q -> c;`.
- **Conditions on measurement results:** `if (c[0]) x q[1];`, `if (c == 2) ...` and `if (!c[0]) ... else ...` become controls on the measured qubits, which QubitBoard treats as classical controls.
- **Ignored**, since they don't change what the circuit does: `OPENQASM`, `include "stdgates.inc"` and `include "qelib1.inc"`, `bit`/`creg` declarations, `pragma` and annotations, `delay`, `nop`, `box` (its contents are used), durations, `output`, `extern`, and calibrations (`defcal`, `cal`, `defcalgrammar`).
  `reset` is ignored on a qubit that hasn't been used yet, since qubits start OFF.

### How it's shown

- The gates in the table above become QubitBoard's gates.
  A `U`, `u3` or similar gate becomes the matching gate when there is one (`u2(0, pi)` is a Hadamard), and otherwise a matrix gate labeled with the gate's name, like `u3`.
- A gate defined in the program becomes a custom gate: a box labeled with its name (and its arguments, like `r(0.5)`), holding its definition.
  When it's used on qubits that aren't neighbors in order, its definition is put in the circuit instead.
  Qiskit defines the standard gates that `stdgates.inc` lacks, such as `sxdg`, `ccz`, `cs` and `mcx`; those are shown as the gate they are.
- Constant angles keep the text you wrote, like `pi/4`.
  Computed angles are written as simply as possible, like `3*pi/4` or `0.5`.

### Columns

Gates are packed into the earliest column they fit in, as other circuit drawers do.
A column's controls apply to every gate in it, so gates with different controls go in different columns, and a column holds at most one swap.
`barrier` makes the gates after it start in a new column on its qubits.

Code QubitBoard wrote itself, recognized by its "One line per column" comment or its `// @qb` lines, keeps **one line per column** instead: statements on the same line share a column when they don't touch the same qubits and have the same controls.
That way, running unedited code never moves gates.

### What can't be shown

- **`input` variables.** Give the variable a value instead, e.g. `float theta = 0.5;`.
- **Reusing qubits:** `reset` on a qubit that has been used, and gates that put a measured qubit back into superposition (like `h` after `measure`), because QubitBoard [defers measurement](../guide/measurement.md).
- **Classical control beyond controls:** measuring inside a condition, loops that depend on measurement results, and conditions other than comparing measured bits with a number.
  On more than one measured bit, only `==` works: `!=`, `!`, `else` and a bare `if (c)` are rejected.
- **Conditions on a qubit that changed after it was measured.** QubitBoard's classical controls read the qubit itself, so a gate that changes the qubit between `measure` and `if` is reported as an error.
- Measuring or resetting inside a gate definition.
- Complex numbers, arrays, values returned by subroutines, `opaque` gates and including other files.
- More than 16 qubits, or more than 10,000 gates.
- Amazon Braket writes its own gate names (`cnot`, `phaseshift`, `zz`, ...), which aren't standard OpenQASM, and QubitBoard doesn't read them yet.

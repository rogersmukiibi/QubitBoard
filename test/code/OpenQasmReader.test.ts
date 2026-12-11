/**
 * Copyright 2026 QubitBoard contributors
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 *     http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

import {Suite, assertThat, assertTrue} from "../TestUtil.js"
import {CircuitStats} from "../../src/circuit/CircuitStats.js"
import {CodeError} from "../../src/code/CodeError.js"
import {Complex} from "../../src/math/Complex.js"
import {OpenQasm3} from "../../src/code/languages/OpenQasm3.js"
import {fromJsonText_CircuitDefinition} from "../../src/circuit/Serializer.js"
import {OPENQASM_FIXTURES} from "./OpenQasmFixtures.js"
import {assertCodeRoundTrip} from "./CodeTestUtil.js"

let suite = new Suite("OpenQasmReader");

let parse = (code: string): string => OpenQasm3.parse(code);
let parseObj = (code: string): {cols: unknown[][], gates?: Array<{id: string, name?: string}>} =>
    JSON.parse(OpenQasm3.parse(code));

let parseError = (code: string): CodeError => {
    try {
        OpenQasm3.parse(code);
    } catch (ex) {
        if (ex instanceof CodeError) {
            return ex;
        }
        throw ex;
    }
    throw new Error(`Expected a CodeError for: ${code}`);
};

/**
 * @returns The state the parsed circuit ends in, little-endian, padded to the given number of qubits.
 */
let simulate = (code: string, qubits: number): Complex[] => {
    let circuit = fromJsonText_CircuitDefinition(OpenQasm3.parse(code));
    circuit = circuit.withWireCount(Math.max(qubits, circuit.numWires));
    for (let col = 0; col < circuit.columns.length; col++) {
        for (let row = 0; row < circuit.numWires; row++) {
            let reason = circuit.gateAtLocIsDisabledReason(col, row);
            assertThat(reason).withInfo({col, row, code}).isEqualTo(undefined);
        }
    }
    let state = CircuitStats.fromCircuitAtTime(circuit, 0).finalState;
    let result: Complex[] = [];
    for (let i = 0; i < 1 << qubits; i++) {
        result.push(state.cell(0, i));
    }
    return result;
};

/**
 * Checks that two states are equal up to global phase.
 */
let assertSameStateUpToPhase = (actual: Complex[], expected: Complex[], info: object): void => {
    let k = 0;
    for (let i = 0; i < expected.length; i++) {
        if (expected[i].abs() > expected[k].abs()) {
            k = i;
        }
    }
    let phase = actual[k].abs() < 0.001 ? Complex.ONE : actual[k].dividedBy(expected[k]);
    phase = phase.dividedBy(phase.abs());
    let unphased = actual.map(e => e.dividedBy(phase));
    assertThat(unphased).withInfo(info).isApproximatelyEqualTo(expected, 0.001);
};

let assertSameState = (code: string, expectedCode: string, qubits: number): void => {
    assertSameStateUpToPhase(simulate(code, qubits), simulate(expectedCode, qubits), {code, expectedCode});
};

/** A prefix that rotates each of 4 qubits differently, so that states reveal wrong relative phases. */
const SCRAMBLE = 'qubit[4] q;\nry(0.3) q[0]; rz(0.7) q[0]; ry(0.7) q[1]; rz(1.2) q[1]; ' +
    'ry(1.1) q[2]; rz(1.8) q[2]; ry(1.5) q[3]; rz(2.3) q[3];\n';

for (let fixture of OPENQASM_FIXTURES) {
    suite.testUsingWebGL(`fixture_${fixture.name}_${fixture.source.replace(/\W+/g, '_')}`, () => {
        let expected: Complex[] = [];
        for (let i = 0; i < fixture.state.length; i += 2) {
            expected.push(new Complex(fixture.state[i], fixture.state[i + 1]));
        }
        assertSameStateUpToPhase(simulate(fixture.qasm, fixture.qubits), expected, {fixture});
    });
}

suite.test("layout_packsGatesIntoEarliestColumn", () => {
    assertThat(parse("h q[0];\nh q[1];\ncx q[0], q[1];")).isEqualTo('{"cols":[["H","H"],["•","X"]]}');
    assertThat(parse("x q[0];\nx q[0];")).isEqualTo('{"cols":[["X"],["X"]]}');
    assertThat(parse("measure q[0];\nmeasure q[1];")).isEqualTo('{"cols":[["Measure","Measure"]]}');
    // A column's controls apply to every gate in it, so gates only share a column when their controls match.
    assertThat(parse("cx q[0], q[1];\nh q[2];")).isEqualTo('{"cols":[["•","X"],[1,1,"H"]]}');
    assertThat(parse("cx q[0], q[1];\ncx q[0], q[2];")).isEqualTo('{"cols":[["•","X","X"]]}');
    // A column holds at most one swap.
    assertThat(parse("swap q[0], q[1];\nswap q[2], q[3];")).isEqualTo(
        '{"cols":[["Swap","Swap"],[1,1,"Swap","Swap"]]}');
});

suite.test("layout_barrierStartsColumn", () => {
    assertThat(parse("h q[0];\nbarrier q;\nh q[1];")).isEqualTo('{"cols":[["H"],[1,"H"]]}');
    assertThat(parse("qubit[3] q;\nh q[0];\nbarrier q[0], q[1];\nh q[1];\nh q[2];")).isEqualTo(
        '{"cols":[["H",1,"H"],[1,"H"]]}');
});

suite.test("layout_wideGates", () => {
    assertThat(parse("rx(0.5) q[0];\nh q[0];\nh q[1];")).isEqualTo(
        '{"cols":[[{"id":"Rxft","arg":"0.5"},"H"],["H"]]}');
});

suite.test("layout_codeWrittenByQubitBoardKeepsOneLinePerColumn", () => {
    let header = 'OPENQASM 3.0;\ninclude "stdgates.inc";\n' +
        '// One line per column. "// @qb" lines hold QubitBoard-only gates; other QASM tools ignore them.\n' +
        'qubit[2] q;\n';
    assertThat(parse(header + "h q[0];\nh q[1];")).isEqualTo('{"cols":[["H"],[1,"H"]]}');
    assertThat(parse("h q[0];\n// @qb Chance2 q[0]\nh q[1];")).isEqualTo('{"cols":[["H"],["Chance2"],[1,"H"]]}');
});

suite.test("gates_standardLibrary", () => {
    assertThat(parse("sxdg q[0];")).isEqualTo('{"cols":[["X^-½"]]}');
    assertThat(parse("u1(pi/4) q[0];")).isEqualTo('{"cols":[[{"id":"Z^ft","arg":"(pi/4)/pi"}]]}');
    assertThat(parse("CX q[0], q[1];")).isEqualTo('{"cols":[["•","X"]]}');
    assertThat(parse("c3x q[0], q[1], q[2], q[3];")).isEqualTo('{"cols":[["•","•","•","X"]]}');
    assertThat(parse("csx q[0], q[1];")).isEqualTo('{"cols":[["•","X^½"]]}');
    assertThat(parse("id q[0]; u0(1) q[1];")).isEqualTo('{"cols":[]}');
});

suite.test("gates_generalSingleQubitGates", () => {
    // Recognized as a standard gate up to global phase, which doesn't matter when the gate isn't controlled.
    assertThat(parse("U(pi/2, 0, pi) q[0];")).isEqualTo('{"cols":[["H"]]}');
    assertThat(parse("u3(pi, 0, pi) q[0];")).isEqualTo('{"cols":[["X"]]}');
    assertThat(parse("u2(0, pi) q[0];")).isEqualTo('{"cols":[["H"]]}');
    // Otherwise a matrix gate labeled with the gate's name.
    let obj = parseObj("u3(0.1, 0.2, 0.3) q[0];");
    assertThat(obj.gates!.map(e => e.name)).isEqualTo(["u3"]);
    assertThat(obj.cols).isEqualTo([[obj.gates![0].id]]);
    assertSameState(SCRAMBLE + "u3(0.1, 0.2, 0.3) q[1];", SCRAMBLE + "rz(0.3) q[1]; ry(0.1) q[1]; rz(0.2) q[1];", 4);
    // Under a control the phase matters: QASM 3's U(θ, φ, λ) is e^(iθ/2) times u3(θ, φ, λ).
    assertSameState(SCRAMBLE + "ctrl @ U(0.5, 0.2, 0.3) q[0], q[2];",
        SCRAMBLE + "p(0.25) q[0]; cu(0.5, 0.2, 0.3, 0) q[0], q[2];", 4);
    // stdgates.inc's u3 is e^(-i(φ+λ)/2) times Qiskit's U3, which cu and qelib1's cu3 control.
    assertSameState(SCRAMBLE + "cu(0.5, 0.2, 0.3, 0.4) q[3], q[1];",
        SCRAMBLE + "p(0.65) q[3]; ctrl @ u3(0.5, 0.2, 0.3) q[3], q[1];", 4);
    assertSameState(SCRAMBLE + "ctrl @ u3(0.5, 0.2, 0.3) q[0], q[1];",
        SCRAMBLE + "p(-0.25) q[0]; cu3(0.5, 0.2, 0.3) q[0], q[1];", 4);
});

suite.test("gates_twoQubitLibraryGates", () => {
    assertSameState(SCRAMBLE + "rzz(0.3) q[0], q[1];", SCRAMBLE + "cx q[0], q[1]; rz(0.3) q[1]; cx q[0], q[1];", 4);
    assertSameState(SCRAMBLE + "rxx(0.3) q[2], q[3];",
        SCRAMBLE + "h q[2]; h q[3]; cx q[2], q[3]; rz(0.3) q[3]; cx q[2], q[3]; h q[2]; h q[3];", 4);
    assertThat(parseObj("rzz(0.3) q[0], q[1];").gates!.map(e => e.name)).isEqualTo(["rzz(0.3)"]);
});

suite.test("modifiers_pow", () => {
    assertThat(parse("pow(0.5) @ x q[0];")).isEqualTo('{"cols":[[{"id":"X^ft","arg":"0.5"}]]}');
    assertThat(parse("pow(0.5) @ cx q[0], q[1];")).isEqualTo('{"cols":[["•",{"id":"X^ft","arg":"0.5"}]]}');
    assertThat(parse("pow(-1) @ t q[0];")).isEqualTo('{"cols":[["Z^-¼"]]}');
    assertThat(parse("pow(2) @ s q[0];")).isEqualTo('{"cols":[["Z^½"],["Z^½"]]}');
    assertThat(parse("pow(0) @ h q[0];")).isEqualTo('{"cols":[]}');
    assertSameState(SCRAMBLE + "pow(0.5) @ h q[1]; pow(0.5) @ h q[1];", SCRAMBLE + "h q[1];", 4);
    assertSameState(SCRAMBLE + "ctrl @ pow(0.5) @ h q[0], q[1]; ctrl @ pow(0.5) @ h q[0], q[1];",
        SCRAMBLE + "ch q[0], q[1];", 4);
    assertSameState(SCRAMBLE + "pow(0.25) @ rx(0.8) q[2];", SCRAMBLE + "rx(0.2) q[2];", 4);
    assertThat(parseError("qubit[2] q;\npow(0.5) @ swap q[0], q[1];").line).isEqualTo(2);
});

suite.test("modifiers_invAndControls", () => {
    assertThat(parse("inv @ rx(0.3) q[0];")).isEqualTo('{"cols":[[{"id":"Rxft","arg":"-(0.3)"}]]}');
    assertThat(parse("ctrl(2) @ negctrl @ x q[0], q[1], q[2], q[3];")).isEqualTo('{"cols":[["•","•","◦","X"]]}');
    assertThat(parse("negctrl(2) @ h q[3], q[1], q[0];")).isEqualTo('{"cols":[["H","◦",1,"◦"]]}');
    assertSameState(SCRAMBLE + "inv @ u3(0.1, 0.2, 0.3) q[0]; u3(0.1, 0.2, 0.3) q[0];", SCRAMBLE, 4);
    assertSameState(SCRAMBLE + "inv @ ctrl @ u3(0.1, 0.2, 0.3) q[1], q[0]; ctrl @ u3(0.1, 0.2, 0.3) q[1], q[0];",
        SCRAMBLE, 4);
});

suite.test("gphase", () => {
    assertThat(parse("gphase(pi);")).isEqualTo('{"cols":[]}');
    // A global phase controlled by a qubit is a phase gate on that qubit.
    assertThat(parse("ctrl @ gphase(pi/2) q[0];")).isEqualTo('{"cols":[[{"id":"Z^ft","arg":"(pi/2)/pi"}]]}');
    assertSameState(SCRAMBLE + "ctrl(2) @ gphase(0.7) q[1], q[3];", SCRAMBLE + "cp(0.7) q[1], q[3];", 4);
    // PennyLane writes gphase with a qubit operand.
    assertThat(parse("OPENQASM 2.0;\ninclude \"qelib1.inc\";\nqreg q[1];\ngphase(-0.785) q[0];")).isEqualTo('{"cols":[]}');
    // The phase inside a definition matters once the defined gate is controlled.
    assertSameState(SCRAMBLE + "gate myx a { U(pi, 0, pi) a; gphase(-pi/2); }\nctrl @ myx q[0], q[1];",
        SCRAMBLE + "cx q[0], q[1];", 4);
});

suite.test("definitions_areBoxes", () => {
    assertThat(parse("gate oracle a, b { cz a, b; }\noracle q[0], q[1];")).isEqualTo(
        '{"cols":[["~oracle"]],"gates":[{"id":"~oracle","name":"oracle","circuit":{"cols":[["•","Z"]]}}]}');
    assertThat(parse("gate oracle a, b { cz a, b; }\nctrl @ oracle q[2], q[0], q[1];")).isEqualTo(
        '{"cols":[["~oracle",1,"•"]],"gates":[{"id":"~oracle","name":"oracle","circuit":{"cols":[["•","Z"]]}}]}');
    // A box covers neighboring qubits in order; other calls are expanded.
    assertThat(parse("gate oracle a, b { cz a, b; }\noracle q[0], q[2];")).isEqualTo('{"cols":[["•",1,"Z"]]}');
    assertThat(parse("gate oracle a, b { cx a, b; }\noracle q[1], q[0];")).isEqualTo('{"cols":[["X","•"]]}');
    // One custom gate per set of arguments.
    let obj = parseObj("gate r(t) a { rx(t) a; }\nr(0.5) q[0];\nr(0.7) q[0];\nr(0.5) q[1];");
    assertThat(obj.gates!.map(e => e.name)).isEqualTo(["r(0.5)", "r(0.7)"]);
    assertThat(parseObj("gate oracle a, b { cz a, b; h a; }\ninv @ oracle q[0], q[1];").gates!.map(e => e.name)).
        isEqualTo(["oracle†"]);
    assertSameState(SCRAMBLE + "gate g(t) a, b { ry(t) a; cx a, b; }\ninv @ g(0.4) q[1], q[2];",
        SCRAMBLE + "cx q[1], q[2]; ry(-0.4) q[1];", 4);
    assertSameState(SCRAMBLE + "gate g(t) a, b { ry(t) a; cx a, b; }\npow(2) @ g(0.4) q[1], q[2];",
        SCRAMBLE + "ry(0.4) q[1]; cx q[1], q[2]; ry(0.4) q[1]; cx q[1], q[2];", 4);
    // Definitions can use other definitions.
    assertSameState(SCRAMBLE + "gate a1 x { h x; }\ngate a2 x, y { a1 x; cx x, y; }\na2 q[2], q[3];",
        SCRAMBLE + "h q[2]; cx q[2], q[3];", 4);
    // Qiskit numbers the names of the gates it defines.
    assertThat(parseObj("gate _mygate_44 a, b { cz a, b; }\n_mygate_44 q[0], q[1];").gates!.map(e => e.name)).
        isEqualTo(["mygate"]);
});

suite.test("definitions_ofStandardGatesBecomeStandardGates", () => {
    // Qiskit defines the gates that aren't in stdgates.inc.
    assertThat(parse("gate sxdg a { s a; h a; s a; }\nsxdg q[0];")).isEqualTo('{"cols":[["X^-½"]]}');
    assertThat(parse("gate ccz a, b, c { h c; ccx a, b, c; h c; }\nccz q[0], q[1], q[2];")).isEqualTo(
        '{"cols":[["•","•","Z"]]}');
    assertThat(parse("gate unitary _gate_q_0 { U(pi, pi/2, -pi/2) _gate_q_0; }\nunitary q[0];")).isEqualTo(
        '{"cols":[["X"]]}');
    assertThat(parseObj("gate unitary a { U(0.1, 0.2, 0.3) a; }\nunitary q[0];").gates!.map(e => e.name)).
        isEqualTo(["unitary"]);
});

suite.test("measurement_andClassicalControl", () => {
    assertThat(parse("qubit[2] q;\nbit[2] c;\nh q[0];\nc[0] = measure q[0];\nif (c[0]) x q[1];")).isEqualTo(
        '{"cols":[["H"],["Measure"],["•","X"]]}');
    assertThat(parse("qreg q[2];\ncreg m_a[1];\nmeasure q[0] -> m_a[0];\nif (m_a==1) x q[1];")).isEqualTo(
        '{"cols":[["Measure"],["•","X"]]}');
    assertThat(parse("qubit[2] q;\nbit[1] m_a;\nm_a[0] = measure q[0];\nif (m_a!=0) x q[1];")).isEqualTo(
        '{"cols":[["Measure"],["•","X"]]}');
    assertThat(parse("qubit[3] q;\nbit[2] c;\nc = measure q[0:1];\nif (c == 2) x q[2];")).isEqualTo(
        '{"cols":[["Measure","Measure"],["◦","•","X"]]}');
    assertThat(parse("qubit[2] q;\nbit c;\nc = measure q[0];\nif (!c) { x q[1]; } else { z q[1]; }")).isEqualTo(
        '{"cols":[["Measure"],["◦","X"],["•","Z"]]}');
    assertThat(parse("qubit[1] q;\nbit b = measure q[0];")).isEqualTo('{"cols":[["Measure"]]}');
});

suite.test("measurement_limits", () => {
    // Qubits start in the OFF state, so resetting one that hasn't been used yet does nothing.
    assertThat(parse("qubit[2] q;\nreset q;\nh q[0];")).isEqualTo('{"cols":[["H"]]}');
    assertThat(parseError("qubit[1] q;\nh q[0];\nreset q[0];").message).isEqualTo(
        "QubitBoard can't reset q[0] after it has been used: it can't reuse qubits.");
    assertThat(parseError("qubit[1] q;\nh q[0];\nmeasure q[0];\nh q[0];").line).isEqualTo(4);
    assertThat(parseError("qubit[2] q;\nbit[2] c;\nc[0] = measure q[0];\nif (c[0]) { c[1] = measure q[1]; }").line).
        isEqualTo(4);
    assertThat(parseError("qubit[2] q;\nbit c;\nc = measure q[0];\nwhile (c) { x q[0]; }").line).isEqualTo(4);
    assertThat(parseError("qubit[3] q;\nbit[2] c;\nc = measure q[0:1];\nif (c != 0) x q[2];").line).isEqualTo(4);
});

suite.test("classical_loopsAndVariables", () => {
    assertThat(parse("const int n = 3;\nqubit[n] q;\nfor int i in [0:n-1] { h q[i]; }")).isEqualTo(
        '{"cols":[["H","H","H"]]}');
    assertThat(parse("qubit[3] q;\nfor uint i in {0, 2} x q[i];")).isEqualTo('{"cols":[["X",1,"X"]]}');
    assertThat(parse("qubit[4] q;\nfor int i in [0:2:3] x q[i];")).isEqualTo('{"cols":[["X",1,"X"]]}');
    assertThat(parse("qubit[2] q;\nint k = 0;\nwhile (k < 2) { x q[k]; k += 1; }")).isEqualTo('{"cols":[["X","X"]]}');
    assertThat(parse("qubit[3] q;\nfor int i in [0:2] { if (i == 1) continue; x q[i]; }")).isEqualTo(
        '{"cols":[["X",1,"X"]]}');
    assertThat(parse("qubit[3] q;\nfor int i in [0:2] { if (i == 1) break; x q[i]; }")).isEqualTo('{"cols":[["X"]]}');
    assertThat(parse("qubit q;\nbool flip = true;\nif (flip) x q;")).isEqualTo('{"cols":[["X"]]}');
    assertThat(parse("qubit q;\nint m = 2;\nswitch (m) { case 1 { x q; } case 2, 3 { h q; } default { z q; } }")).
        isEqualTo('{"cols":[["H"]]}');
    assertThat(parseError("qubit q;\nwhile (true) { x q; }").line).isEqualTo(2);
});

suite.test("classical_angles", () => {
    // Constant angles keep their text; computed ones are written as simply as possible.
    assertThat(parse("rx(0.5 * pi) q[0];")).isEqualTo('{"cols":[[{"id":"Rxft","arg":"0.5 * pi"}]]}');
    assertThat(parse("float[64] a = pi / 4;\nrx(a) q[0];")).isEqualTo('{"cols":[[{"id":"Rxft","arg":"pi/4"}]]}');
    assertThat(parse("angle a = 3 * pi / 4;\nrx(-a) q[0];")).isEqualTo('{"cols":[[{"id":"Rxft","arg":"-3*pi/4"}]]}');
    assertThat(parse("OPENQASM 2.0;\nrx(pi^2) q[0];")).isEqualTo('{"cols":[[{"id":"Rxft","arg":"pi^2"}]]}');
    // In OpenQASM 3, ^ is exclusive or.
    assertThat(parse("OPENQASM 3.0;\nrx(3 ^ 1) q[0];")).isEqualTo('{"cols":[[{"id":"Rxft","arg":"2"}]]}');
    assertThat(parse("rx(arccos(0)) q[0];")).isEqualTo('{"cols":[[{"id":"Rxft","arg":"acos(0)"}]]}');
    assertThat(parse("rx(floor(2.5)) q[0];")).isEqualTo('{"cols":[[{"id":"Rxft","arg":"2"}]]}');
    assertThat(parse("rx(τ/8) q[0];")).isEqualTo('{"cols":[[{"id":"Rxft","arg":"(2*pi)/8"}]]}');
    assertThat(parse("rx(euler) q[0];")).isEqualTo('{"cols":[[{"id":"Rxft","arg":"e"}]]}');
    // Exporters write floats in full.
    assertThat(parse("ry(1.1199999999999999) q[0];")).isEqualTo('{"cols":[[{"id":"Ryft","arg":"1.12"}]]}');
});

suite.test("subroutines", () => {
    assertThat(parse("qubit[2] q;\ndef bell(qubit a, qubit b) { h a; cx a, b; }\nbell(q[0], q[1]);")).isEqualTo(
        '{"cols":[["H"],["•","X"]]}');
    assertThat(parse("qubit q;\ndef r(angle t, qubit a) { rx(t) a; }\nr(pi/3, q);")).isEqualTo(
        '{"cols":[[{"id":"Rxft","arg":"pi/3"}]]}');
    assertThat(parse("qubit[3] q;\ndef all(qubit[3] r) { for int i in [0:2] h r[i]; }\nall(q);")).isEqualTo(
        '{"cols":[["H","H","H"]]}');
});

suite.test("registers_indexingAndAliases", () => {
    assertThat(parse("qubit[4] q;\nlet a = q[1:2];\nh a;")).isEqualTo('{"cols":[[1,"H","H"]]}');
    assertThat(parse("qubit[4] q;\nh q[{0, 3}];")).isEqualTo('{"cols":[["H",1,1,"H"]]}');
    assertThat(parse("qubit[4] q;\nx q[-1];")).isEqualTo('{"cols":[[1,1,1,"X"]]}');
    assertThat(parse("qubit[4] q;\nlet b = q[0] ++ q[3];\ncx b[0], b[1];")).isEqualTo('{"cols":[["•",1,1,"X"]]}');
    assertThat(parse("h $0;\ncx $0, $2;")).isEqualTo('{"cols":[["H"],["•",1,"X"]]}');
    // Registers broadcast: one gate per index.
    assertThat(parse("qubit[2] a;\nqubit[2] b;\ncx a, b;")).isEqualTo('{"cols":[["•",1,"X"],[1,"•",1,"X"]]}');
    assertThat(parse("qubit[2] a;\nqubit b;\ncx a, b;")).isEqualTo('{"cols":[["•",1,"X"],[1,"•","X"]]}');
});

suite.test("ignoredStatements", () => {
    assertThat(parse([
        'OPENQASM 3.1;',
        'include "stdgates.inc";',
        'defcalgrammar "openpulse";',
        'cal { extern port d0; }',
        'defcal x $0 { play(d0, gaussian(1.0, 160dt, 40dt)); }',
        'pragma qiskit.simulator noise model "qpu1.noise"',
        '#pragma braket verbatim',
        'output bit c;',
        'qubit[2] q;',
        '@openqasm.noswap',
        'box [100ns] { h q[0]; }',
        'delay[200dt] q[1];',
        'nop q[1];',
        'duration d = 300ns;',
        'stretch s;',
        'barrier;'
    ].join('\n'))).isEqualTo('{"cols":[["H"]]}');
});

suite.test("errors", () => {
    assertThat(parseError("input float theta;\nrx(theta) q[0];").message).isEqualTo(
        "QubitBoard needs a value for the input 'theta'. Replace the line with, e.g., 'float theta = 0.5;'.");
    assertThat(parseError('include "mylib.inc";').message).isEqualTo(
        "QubitBoard can't read 'mylib.inc': only \"stdgates.inc\" and \"qelib1.inc\" can be included.");
    assertThat(parseError("opaque magic a;\nmagic q[0];").line).isEqualTo(2);
    assertThat(parseError("qubit[2] q;\n\nfoo q[0];").message).isEqualTo("Unknown gate 'foo'.");
    assertThat(parseError("qubit[2] q;\ncx q[0], q[0];").line).isEqualTo(2);
    assertThat(parseError("qubit[2] q;\nh q[2];").line).isEqualTo(2);
    assertThat(parseError("qubit[17] q;").line).isEqualTo(1);
    assertThat(parseError("qubit[2] q;\nrx(1, 2) q[0];").line).isEqualTo(2);
    assertThat(parseError("qubit[2] q;\nh q[0]\nh q[1];").line).isEqualTo(2);
    assertThat(parseError("gate g a {\n  h a;\n  foo a;\n}\ng q[0];").line).isEqualTo(3);
    assertThat(parseError("qubit[2] q;\ngate g a, b { h a; }\npow(0.5) @ g q[0], q[1];").line).isEqualTo(3);
    assertTrue(parseError("qubit q;\nfor int i in [0:100000] x q;").message.length > 0);
});

suite.test("measurement_conditionNeedsTheMeasuredValue", () => {
    // QubitBoard's classical controls read the qubit, so the qubit must still hold the measured value.
    assertThat(parseError("qubit[2] q;\nbit c;\nc = measure q[0];\nx q[0];\nif (c) x q[1];").message).isEqualTo(
        "q[0] changed after it was measured into 'c', and QubitBoard can only control on the qubit's current value.");
    assertThat(parseError("qubit[2] q;\nbit c;\nc = measure q[0];\nswap q[0], q[1];\nif (c) x q[1];").line).isEqualTo(5);
    // Using the measured qubit as a control doesn't change it. Both gates depend on q[0] being ON, so they share a column.
    assertThat(parse("qubit[3] q;\nbit c;\nc = measure q[0];\ncx q[0], q[2];\nif (c) x q[1];")).isEqualTo(
        '{"cols":[["Measure"],["•","X","X"]]}');
    assertThat(parseError("qubit[1] q;\nbit c;\nc = measure q[0];\nif (c) x q[0];").message).isEqualTo(
        "QubitBoard can't change q[0] depending on its own measurement.");
});

suite.test("definitions_expandedPhaseCountsOnce", () => {
    let defs = "gate a1 x { gphase(0.3); rx(0.2) x; }\ngate a2 x, y { a1 x; ctrl @ a1 x, y; gphase(-0.1); }\n" +
        "gate b x, y { a1 x; cx x, y; }\n";
    assertSameState(SCRAMBLE + defs + "a2 q[2], q[0];",
        SCRAMBLE + "rx(0.2) q[2]; p(0.3) q[2]; crx(0.2) q[2], q[0];", 4);
    assertSameState(SCRAMBLE + defs + "ctrl @ b q[3], q[2], q[0];",
        SCRAMBLE + "p(0.3) q[3]; crx(0.2) q[3], q[2]; ccx q[3], q[2], q[0];", 4);
    assertSameState(SCRAMBLE + defs + "ctrl @ a2 q[3], q[2], q[0];",
        SCRAMBLE + "p(0.2) q[3]; crx(0.2) q[3], q[2]; ctrl(2) @ rx(0.2) q[3], q[2], q[0]; " +
        "ctrl @ p(0.3) q[3], q[2];", 4);
});

suite.test("limits_gateCountIncludesRepeatsAndExpansions", () => {
    assertTrue(parseError("qubit q;\npow(20000) @ x q;").message.indexOf('10000') !== -1);
    assertTrue(parseError("qubit q;\npow(100000000) @ x q;").message.indexOf('10000') !== -1);
    let doubling = "gate g0 a { x a; }\n";
    for (let i = 0; i < 16; i++) {
        doubling += `gate g${i + 1} a { g${i} a; g${i} a; }\n`;
    }
    assertTrue(parseError(doubling + "g16 q[0];").message.indexOf('10000') !== -1);
    let swapped = "gate g0 a, b { cx a, b; }\n";
    for (let i = 0; i < 30; i++) {
        swapped += `gate g${i + 1} a, b { g${i} b, a; g${i} b, a; }\n`;
    }
    assertTrue(parseError(swapped + "g30 q[0], q[1];").message.indexOf('10000') !== -1);
});

suite.test("modifiers_fractionalPowersOfDiagonalGates", () => {
    let half = (5 - 2 * Math.PI) / 2;
    assertSameState(SCRAMBLE + "pow(0.5) @ U(0, 0, 5) q[1];", SCRAMBLE + `p(${half}) q[1];`, 4);
    assertSameState(SCRAMBLE + "gate w a { p(5) a; }\nctrl @ pow(0.5) @ w q[0], q[1];",
        SCRAMBLE + `cp(${half}) q[0], q[1];`, 4);
    assertSameState(SCRAMBLE + "gate w a { s a; t a; }\nctrl @ pow(0.5) @ w q[0], q[1];",
        SCRAMBLE + "cp(3*pi/8) q[0], q[1];", 4);
    assertThat(parse("gate w a { rz(0.3) a; }\npow(0.5) @ w q[0];")).isEqualTo('{"cols":[[{"id":"Rzft","arg":"0.15"}]]}');
});

suite.test("roundTrip_keepsHowNumbersAreWritten", () => {
    for (let arg of ["1e-3", "1.50", ".5", "2.0", "0.10", "0.30000000000000004"]) {
        assertCodeRoundTrip(OpenQasm3, {cols: [[{id: "Rzft", arg}], ["•", {id: "Rxft", arg}]]});
    }
});

suite.test("definitions_onlySeeTheirArgumentsAndConstants", () => {
    assertThat(parseError("qubit[4] q;\ngate g a { cx a, q[2]; }\ng q[1];").line).isEqualTo(2);
    assertThat(parseError("qubit[4] q;\ngate g a, b { cx a, q[2]; h b; }\ng q[3], q[0];").line).isEqualTo(2);
    assertThat(parseError("float th = 0.1;\ngate g x { rx(th) x; }\ng q[0];").message).isEqualTo("Unknown name 'th'.");
    assertTrue(parse("const float th = 0.1;\ngate g x { rx(th) x; }\ng q[0];").indexOf('"name":"g"') !== -1);
    assertThat(parseError("qubit q;\nfloat th = 0.1;\ndef f(qubit a) { rx(th) a; }\nf(q);").line).isEqualTo(3);
});

suite.test("errors_invalidInputIsRejected", () => {
    assertThat(parseError("gate g a {\n  h a;\n  measure a;\n}\ng q[0];").line).isEqualTo(3);
    assertThat(parseError("h q[0];\n/* unfinished\nx q[0];").message).isEqualTo("A comment is missing its closing '*/'.");
    assertThat(parseError('rx("0101") q[0];').message).isEqualTo("Expected an angle but found '\"0101\"'.");
    assertThat(parseError("OPENQASM 3.0;\nrx(pi^2) q[0];").message).isEqualTo(
        "'^' is exclusive or in OpenQASM 3, and needs whole numbers. Write powers with '**'.");
    assertThat(parseError("rx(" + "(".repeat(5000) + "1" + ")".repeat(5000) + ") q[0];").message).isEqualTo(
        "The code is nested too deeply for QubitBoard to read.");
});

suite.test("errors_messages", () => {
    assertThat(parseError("qubit[2] q;\ncx q[0], q[1]\nh q[0];").message).isEqualTo("Missing ';' after 'cx q[0], q[1]'.");
    assertThat(parseError("gate g a, b { ctrl @ x a, a; }\ng q[0], q[1];").message).isEqualTo(
        "'a' is used more than once in 'x'.");
    assertThat(parseError("qubit[3] q;\nbit[2] c;\nc = measure q[0:1];\nif (c != 0) x q[2];").message).isEqualTo(
        "QubitBoard can't negate a condition on more than one measured bit. Compare with a number instead, like 'c == 2'.");
});

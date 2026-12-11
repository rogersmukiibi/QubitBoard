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
import {CircuitDefinition} from "../../src/circuit/CircuitDefinition.js"
import {CircuitStats} from "../../src/circuit/CircuitStats.js"
import {EXAMPLE_CIRCUITS} from "../../src/ui/examples.js"
import {Serializer} from "../../src/circuit/Serializer.js"

let suite = new Suite("Examples");

const load = (json: object): CircuitDefinition => Serializer.fromJson(CircuitDefinition, json);

suite.test("titlesInMenuOrder", () => {
    assertThat(EXAMPLE_CIRCUITS.map(e => e.title)).isEqualTo([
        "Grover Search",
        "Shor Period Finding",
        "Bell Inequality Test (CHSH)",
        "Quantum Teleportation",
        "Superdense Coding",
        "Delayed Choice Eraser",
        "Symmetry Breaking",
        "Quantum Fourier Transform",
        "Reversible Addition",
        "Magic State Distillation",
        "Schrödinger's cat on 6 qubits",
        "EPR pair (Bell's state, detailed)",
        "EPR pair (Bell's state)",
        "CCNOT (Toffoli) gate",
        "CCNOT (Toffoli) gate, decomposition",
        "QFT (2 Qubits)",
        "QFT (3 Qubits)",
        "QFT (4 Qubits)",
        "Quantum State Right-Shift",
        "Quantum State Left-Shift",
        "Qubit Optimized State Shift (5 Qubits)",
        "Qubit Optimized State Shift (6 Qubits)"
    ]);
    let ids = EXAMPLE_CIRCUITS.map(e => e.id);
    assertThat(ids.filter((id, i) => ids.indexOf(id) !== i)).isEqualTo([]);
});

suite.test("everyExampleLoadsCleanly", () => {
    for (let example of EXAMPLE_CIRCUITS) {
        let circuit = load(example.circuit);
        let problems: string[] = [];
        for (let col = 0; col < circuit.columns.length; col++) {
            for (let row = 0; row < circuit.numWires; row++) {
                let gate = circuit.gateInSlot(col, row);
                if (gate !== undefined && gate.name === 'Parse Error') {
                    problems.push(`unknown gate at ${col},${row}`);
                }
                let reason = circuit.gateAtLocIsDisabledReason(col, row);
                if (reason !== undefined) {
                    problems.push(`disabled gate at ${col},${row}: ${reason}`);
                }
            }
        }
        assertThat(problems).withInfo({example: example.title}).isEqualTo([]);
    }
});

/** Checks that two circuits map every basis state on the given wires to the same state. */
const assertSameOnBasisStates = (title: string, otherCols: unknown[][], wires: number): void => {
    let example = EXAMPLE_CIRCUITS.find(e => e.title === title)!;
    for (let k = 0; k < 1 << wires; k++) {
        let init = Array.from({length: wires}, (_, i) => (k >> i) & 1);
        let actual = CircuitStats.fromCircuitAtTime(load({...example.circuit, init}), 0).finalState;
        let expected = CircuitStats.fromCircuitAtTime(load({cols: otherCols, init}), 0).finalState;
        assertThat(actual).withInfo({title, k}).isApproximatelyEqualTo(expected, 0.001);
    }
};

suite.testUsingWebGL("ccnotDecompositionIsCcnot", () => {
    assertSameOnBasisStates("CCNOT (Toffoli) gate, decomposition", [["•", "•", "X"]], 3);
});

suite.testUsingWebGL("shiftsIncrementAndDecrement", () => {
    assertSameOnBasisStates("Quantum State Right-Shift", [["inc5"]], 5);
    assertSameOnBasisStates("Quantum State Left-Shift", [["dec5"]], 5);
});

suite.test("examplesWithSlicers", () => {
    let example = EXAMPLE_CIRCUITS.find(e => e.title === "Qubit Optimized State Shift (5 Qubits)")!;
    assertTrue(JSON.stringify(example.circuit).indexOf('"Slicer6"') !== -1);
});

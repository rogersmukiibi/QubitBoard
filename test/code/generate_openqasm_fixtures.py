# Copyright 2026 QubitBoard contributors
#
# Licensed under the Apache License, Version 2.0 (the "License");
# you may not use this file except in compliance with the License.
# You may obtain a copy of the License at
#
#     http://www.apache.org/licenses/LICENSE-2.0
#
# Unless required by applicable law or agreed to in writing, software
# distributed under the License is distributed on an "AS IS" BASIS,
# WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
# See the License for the specific language governing permissions and
# limitations under the License.

"""
Writes test/code/OpenQasmFixtures.ts: OpenQASM written by real exporters, with the state each circuit produces.

Every circuit starts by rotating each qubit by a different angle, so that the final state depends on relative phases
that a wrong controlled gate would change. States are listed little-endian (qubit 0 is the low bit), which is
QubitBoard's order.

    pip install qiskit cirq-core pennylane pytket
    python test/code/generate_openqasm_fixtures.py
"""

import json
import os

import numpy as np

import cirq
import pennylane as qml
import pytket
import pytket.qasm
import qiskit
from qiskit import QuantumCircuit, qasm2, qasm3
from qiskit.circuit import Parameter
from qiskit.circuit.library import QFTGate, RC3XGate, RCCXGate, RXXGate, RZZGate, UnitaryGate
from qiskit.quantum_info import Statevector

OUT = os.path.join(os.path.dirname(os.path.abspath(__file__)), "OpenQasmFixtures.ts")


def scramble_angles(n):
    return [(0.3 + 0.41 * i, 0.7 + 0.53 * i) for i in range(n)]


def little_endian_from_big(state, n):
    return np.asarray(state).reshape([2] * n).transpose(list(range(n))[::-1]).reshape(-1)


fixtures = []


def add(name, source, qasm, n, state):
    state = np.asarray(state, dtype=complex)
    fixtures.append({
        "name": name,
        "source": source,
        "qubits": n,
        "qasm": qasm,
        "state": [round(float(v), 7) for a in state for v in (a.real, a.imag)],
    })


# ---------------- Qiskit ----------------

def qiskit_circuit(n):
    qc = QuantumCircuit(n)
    for i, (a, b) in enumerate(scramble_angles(n)):
        qc.ry(a, i)
        qc.rz(b, i)
    return qc


def add_qiskit(name, qc):
    state = Statevector(qc).data
    for version, dumps in [("qasm2", qasm2.dumps), ("qasm3", qasm3.dumps)]:
        try:
            text = dumps(qc)
        except Exception as ex:  # The exporter can't write every gate in every version.
            print(f"skipped {name} ({version}): {ex}")
            continue
        add(name, f"qiskit {qiskit.__version__} {version}", text, qc.num_qubits, state)


qc = qiskit_circuit(3)
qc.x(0); qc.y(1); qc.z(2); qc.h(0); qc.s(1); qc.sdg(2); qc.t(0); qc.tdg(1); qc.sx(2); qc.sxdg(0)
qc.rx(0.3, 1); qc.ry(-0.4, 2); qc.rz(1.1, 0); qc.p(0.25, 1); qc.u(0.1, 0.2, 0.3, 2); qc.id(0)
add_qiskit("single_qubit_gates", qc)

qc = qiskit_circuit(4)
qc.cx(0, 1); qc.cy(1, 2); qc.cz(2, 3); qc.ch(3, 0); qc.crx(0.3, 0, 2); qc.cry(0.4, 1, 3); qc.crz(0.5, 2, 0)
qc.cp(0.6, 3, 1); qc.cu(0.1, 0.2, 0.3, 0.4, 0, 3); qc.swap(1, 3); qc.cswap(0, 1, 2); qc.ccx(0, 1, 2)
qc.cs(0, 1); qc.csdg(1, 2); qc.csx(2, 3); qc.ccz(0, 2, 3); qc.mcx([0, 1, 2], 3); qc.mcp(0.3, [0, 1], 2)
add_qiskit("controlled_gates", qc)

qc = qiskit_circuit(3)
qc.rzz(0.3, 0, 1); qc.rxx(0.2, 1, 2); qc.ryy(0.1, 0, 2); qc.iswap(0, 1); qc.ecr(1, 2); qc.dcx(0, 2)
add_qiskit("two_qubit_gates", qc)

th = Parameter("th")
sub = QuantumCircuit(2, name="mygate")
sub.ry(th, 0)
sub.cx(0, 1)
qc = qiskit_circuit(4)
qc.append(sub.assign_parameters({th: 0.5}).to_gate(), [0, 1])
qc.append(sub.assign_parameters({th: 0.7}).to_gate(), [2, 3])
qc.append(sub.assign_parameters({th: 0.5}).to_gate().control(1), [3, 0, 1])
qc.append(sub.assign_parameters({th: 0.5}).to_gate(), [3, 1])
qc.append(UnitaryGate(np.array([[0, 1j], [1j, 0]])), [2])
add_qiskit("custom_gates", qc)

qc = qiskit_circuit(4)
qc.append(QFTGate(4), [0, 1, 2, 3])
qc.append(QFTGate(3).inverse(), [1, 2, 3])
add_qiskit("qft", qc)

qc = qiskit_circuit(3)
qc.h([0, 1, 2])
qc.ccz(0, 1, 2)
qc.h([0, 1, 2]); qc.x([0, 1, 2])
qc.h(2); qc.ccx(0, 1, 2); qc.h(2)
qc.x([0, 1, 2]); qc.h([0, 1, 2])
add_qiskit("grover", qc)


def add_handwritten(name, n, body, build):
    """OpenQASM 3 written by hand, with the state Qiskit gives for the same circuit."""
    scramble = "".join(f"ry({a}) q[{i}];\nrz({b}) q[{i}];\n" for i, (a, b) in enumerate(scramble_angles(n)))
    text = f'OPENQASM 3.0;\ninclude "stdgates.inc";\nqubit[{n}] q;\n{scramble}{body}'
    qc = qiskit_circuit(n)
    build(qc)
    add(name, f"handwritten, state from qiskit {qiskit.__version__}", text, n, Statevector(qc).data)


def controlled_library_gates(qc):
    qc.append(RCCXGate().control(1), [3, 0, 1, 2])
    qc.append(RC3XGate().control(1), [4, 0, 1, 2, 3])
    qc.append(RZZGate(0.3).control(1), [2, 0, 1])
    qc.append(RXXGate(0.4).control(1), [0, 3, 4])


add_handwritten("controlled_library_gates", 5, (
    "ctrl @ rccx q[3], q[0], q[1], q[2];\n"
    "ctrl @ rc3x q[4], q[0], q[1], q[2], q[3];\n"
    "ctrl @ rzz(0.3) q[2], q[0], q[1];\n"
    "ctrl @ rxx(0.4) q[0], q[3], q[4];\n"), controlled_library_gates)


# ---------------- Cirq ----------------

def add_cirq(name, ops, n):
    q = cirq.LineQubit.range(n)
    scramble = [op for i, (a, b) in enumerate(scramble_angles(n)) for op in (cirq.ry(a)(q[i]), cirq.rz(b)(q[i]))]
    circuit = cirq.Circuit(scramble + ops(q))
    state = little_endian_from_big(cirq.final_state_vector(circuit, qubit_order=q, dtype=np.complex128), n)
    for version in ["2.0", "3.0"]:
        text = cirq.qasm(circuit, args=cirq.QasmArgs(version=version))
        add(name, f"cirq {cirq.__version__} qasm{version[0]}", text, n, state)


add_cirq("cirq_mixed", lambda q: [
    cirq.H(q[0]), cirq.CNOT(q[0], q[1]), cirq.X(q[2]) ** 0.3, cirq.CZ(q[1], q[2]) ** 0.5, cirq.ZZ(q[0], q[1]) ** 0.2,
    cirq.CCX(*q), cirq.SWAP(q[0], q[2]) ** 0.5, cirq.PhasedXPowGate(phase_exponent=0.25, exponent=0.5)(q[1]),
    cirq.ISWAP(q[1], q[2]) ** 0.5, cirq.Y(q[0]) ** -0.25, cirq.CSWAP(q[2], q[0], q[1])], 3)
add_cirq("cirq_qft", lambda q: [cirq.qft(*q), cirq.qft(*q[:3], inverse=True)], 4)


# ---------------- PennyLane ----------------

def pennylane_ops():
    qml.Hadamard(0); qml.CNOT([0, 1]); qml.RX(0.3, 2); qml.IsingZZ(0.2, [1, 2]); qml.Toffoli([0, 1, 2])
    qml.PhaseShift(0.4, 1); qml.CRZ(0.5, [0, 2]); qml.SX(1); qml.Rot(0.1, 0.2, 0.3, 2); qml.CSWAP([1, 0, 2])


def pennylane_circuit():
    for i, (a, b) in enumerate(scramble_angles(3)):
        qml.RY(a, i)
        qml.RZ(b, i)
    pennylane_ops()
    return qml.state()


dev = qml.device("default.qubit", wires=3)
node = qml.QNode(pennylane_circuit, dev)
add("pennylane", f"pennylane {qml.__version__} qasm2", qml.to_openqasm(node, measure_all=False)(), 3,
    little_endian_from_big(node(), 3))


# ---------------- pytket ----------------

c = pytket.Circuit(3)
for i, (a, b) in enumerate(scramble_angles(3)):
    c.Ry(a / np.pi, i)
    c.Rz(b / np.pi, i)
c.H(0); c.CX(0, 1); c.Rx(0.3, 2); c.ZZPhase(0.2, 1, 2); c.CCX(0, 1, 2); c.CRz(0.5, 0, 2); c.ISWAP(0.5, 0, 1)
c.CU1(0.25, 2, 0); c.TK1(0.1, 0.2, 0.3, 1)
add("pytket", f"pytket {pytket.__version__} qasm2", pytket.qasm.circuit_to_qasm_str(c), 3,
    little_endian_from_big(c.get_statevector(), 3))


with open(OUT, "w", encoding="utf-8") as f:
    f.write("""/**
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

// Generated by test/code/generate_openqasm_fixtures.py. Don't edit by hand.

/** OpenQASM written by an exporter, and the state it produces, as [re, im] pairs in QubitBoard's (little-endian) order. */
interface OpenQasmFixture {
    name: string;
    source: string;
    qubits: number;
    qasm: string;
    state: number[];
}

const OPENQASM_FIXTURES: OpenQasmFixture[] = """)
    f.write(json.dumps(fixtures, indent=4, ensure_ascii=False))
    f.write(";\n\nexport {OPENQASM_FIXTURES}\nexport type {OpenQasmFixture}\n")
print(f"wrote {len(fixtures)} fixtures to {OUT}")

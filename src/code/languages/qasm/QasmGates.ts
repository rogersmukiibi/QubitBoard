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

/**
 * The operations an OpenQASM program turns into, and the gates QubitBoard shows them as.
 *
 * Standard gates become QubitBoard's own gates. A gate QubitBoard lacks becomes a matrix gate (one qubit) or a box
 * holding its definition. Matrices are computed exactly as the OpenQASM 3 specification defines them, global phase
 * included, because a phase turns into a relative phase once the gate is controlled.
 */

import {Complex} from "../../../math/Complex.js"
import {CustomGateSet} from "../../../circuit/CustomGateSet.js"
import {Gate} from "../../../circuit/Gate.js"
import {Matrix} from "../../../math/Matrix.js"
import {findGateByName} from "../../CircuitCode.js"

/** A gate argument: its value, the formula QubitBoard shows, and the text to show in a gate's name. */
interface Arg {
    value: number;
    /** A formula gate formula with the same value. */
    text: string;
    /** As written in the code, or formatted when it was computed. */
    src: string;
    /** Whether `text` was translated from the code rather than formatted from the value. */
    fromSource: boolean;
}

/** One of QubitBoard's own gates. `arg` is the formula of a formula gate. */
interface NativeG {
    t: 'native';
    id: string;
    arg: Arg | undefined;
}

/** A single-qubit gate QubitBoard has no gate for. */
interface MatrixG {
    t: 'matrix';
    matrix: Matrix;
    name: string;
}

/** A gate defined in the program, shown as a box holding its definition. */
interface BoxG {
    t: 'box';
    box: Box;
}

type G = NativeG | MatrixG | BoxG;

interface GateOp {
    kind: 'gate';
    /** Control kind ('•' or '◦') by wire. */
    controls: Map<number, string>;
    /** Wires, in the order of the gate's qubits. */
    targets: number[];
    gate: G;
    line: number;
}

type Op =
    GateOp |
    {kind: 'measure', wire: number, line: number} |
    {kind: 'barrier', wires: number[] | undefined, line: number} |
    {kind: 'qb', text: string, line: number};

interface Box {
    name: string;
    qubits: number;
    /** The definition, on wires 0..qubits-1. */
    ops: GateOp[];
    /** Global phase of the definition, in radians. */
    phase: number;
    inverse: Box | undefined;
    /** Whether it's a standard gate (like ccz) that the program defined, to be shown as that gate if possible. */
    standard: boolean;
    /** The number of gates it holds, counting those inside boxes it holds. */
    size: number;
}

const CONTROL = '•';
const ANTI_CONTROL = '◦';
const EPSILON = 1e-6;

const FIXED_IDS = ['H', 'X', 'Y', 'Z', 'Z^½', 'Z^-½', 'Z^¼', 'Z^-¼', 'X^½', 'X^-½', 'Y^½', 'Y^-½'];

const FIXED_INVERSES = new Map<string, string>([
    ['Z^½', 'Z^-½'],
    ['Z^-½', 'Z^½'],
    ['Z^¼', 'Z^-¼'],
    ['Z^-¼', 'Z^¼'],
    ['X^½', 'X^-½'],
    ['X^-½', 'X^½'],
    ['Y^½', 'Y^-½'],
    ['Y^-½', 'Y^½']
]);

/** Fixed gates as a power of a formula gate: id -> [formula gate id, exponent]. */
const FIXED_AS_POWER = new Map<string, [string, number]>([
    ['X', ['X^ft', 1]],
    ['Y', ['Y^ft', 1]],
    ['Z', ['Z^ft', 1]],
    ['Z^½', ['Z^ft', 0.5]],
    ['Z^-½', ['Z^ft', -0.5]],
    ['Z^¼', ['Z^ft', 0.25]],
    ['Z^-¼', ['Z^ft', -0.25]],
    ['X^½', ['X^ft', 0.5]],
    ['X^-½', ['X^ft', -0.5]],
    ['Y^½', ['Y^ft', 0.5]],
    ['Y^-½', ['Y^ft', -0.5]]
]);

let _gateCache = new Map<string, Gate | undefined>();
function builtInGate(id: string): Gate | undefined {
    if (!_gateCache.has(id)) {
        _gateCache.set(id, findGateByName(id, new CustomGateSet()));
    }
    return _gateCache.get(id);
}

function native(id: string, arg: Arg | undefined = undefined): NativeG {
    return {t: 'native', id, arg};
}

/**
 * @param approximate Whether the value was computed from a matrix, which QubitBoard holds in single precision.
 * @returns The value as a small fraction like "3/4", or undefined when it isn't one.
 */
function _fraction(v: number, approximate: boolean): [number, number] | undefined {
    for (let q = 1; q <= 64; q++) {
        let p = Math.round(v * q);
        if (Math.abs(p - v * q) < (approximate ? 1e-6 : 1e-9) * q) {
            return [p, q];
        }
    }
    return undefined;
}

function formatNumber(v: number, approximate: boolean = false): string {
    if (Math.abs(v) < (approximate ? 1e-7 : 1e-12)) {
        return '0';
    }
    return String(Number(v.toPrecision(approximate ? 7 : 12)));
}

/**
 * @returns An angle in radians, as simply as possible: "pi/4", "-3*pi/4", "0.3".
 */
function formatAngle(radians: number, approximate: boolean = false): string {
    let f = _fraction(radians / Math.PI, approximate);
    if (f === undefined || f[0] === 0 && Math.abs(radians) > 1e-12) {
        return formatNumber(radians, approximate);
    }
    let [p, q] = f;
    if (p === 0) {
        return '0';
    }
    let sign = p < 0 ? '-' : '';
    let num = Math.abs(p) === 1 ? 'pi' : `${Math.abs(p)}*pi`;
    return q === 1 ? sign + num : `${sign}${num}/${q}`;
}

/**
 * @returns A number of half turns (an exponent of Z), as simply as possible: "1/4", "-3/4", "0.3".
 */
function formatTurns(v: number, approximate: boolean = false): string {
    let f = _fraction(v, approximate);
    if (f === undefined) {
        return formatNumber(v, approximate);
    }
    let [p, q] = f;
    return q === 1 ? String(p) : `${p}/${q}`;
}

function numberArg(value: number, isAngle: boolean, approximate: boolean = false): Arg {
    let text = isAngle ? formatAngle(value, approximate) : formatTurns(value, approximate);
    return {value, text, src: text, fromSource: false};
}

/**
 * @param angle An angle in radians.
 * @returns The same rotation as a number of half turns, for Z^f(t).
 */
function angleToTurns(angle: Arg): Arg {
    if (!angle.fromSource) {
        return numberArg(angle.value / Math.PI, false);
    }
    let inner = angle.text.match(/^pi\s*\*\s*\((.*)\)$/);
    return {value: angle.value / Math.PI, text: inner !== null ? inner[1] : `(${angle.text})/pi`,
        src: angle.src, fromSource: true};
}

function _negate(arg: Arg): Arg {
    return {value: -arg.value, text: `-(${arg.text})`, src: `-(${arg.src})`, fromSource: arg.fromSource};
}

function _scale(arg: Arg, k: number, kText: string, isAngle: boolean): Arg {
    if (!arg.fromSource) {
        return numberArg(arg.value * k, isAngle);
    }
    return {value: arg.value * k, text: `${kText}*(${arg.text})`, src: `${kText}*(${arg.src})`, fromSource: true};
}

function _c(re: number, im: number = 0): Complex {
    return new Complex(re, im);
}

/** Qiskit's U3: [[cos(θ/2), -e^(iλ) sin(θ/2)], [e^(iφ) sin(θ/2), e^(i(φ+λ)) cos(θ/2)]]. */
function u3Matrix(theta: number, phi: number, lambda: number): Matrix {
    let c = Math.cos(theta / 2);
    let s = Math.sin(theta / 2);
    return Matrix.square(
        _c(c), Complex.polar(-s, lambda),
        Complex.polar(s, phi), Complex.polar(c, phi + lambda));
}

function phased(m: Matrix, phase: number): Matrix {
    return phase === 0 ? m : m.times(Complex.polar(1, phase));
}

/**
 * @returns The matrix QubitBoard uses for one of its gates.
 */
function nativeMatrix(g: NativeG): Matrix {
    let gate = builtInGate(g.id);
    if (gate === undefined) {
        throw new Error(`Missing built-in gate: ${g.id}`);
    }
    if (g.arg !== undefined) {
        gate = gate.withParam(g.arg.text);
    }
    let m = gate.knownMatrixAt(0);
    if (m === undefined) {
        throw new Error(`No matrix for ${g.id}`);
    }
    return m;
}

function _principalPower(z: Complex, k: number): Complex {
    // A negative real number can come out with an imaginary part of -0, which would pick the other branch.
    let im = Math.abs(z.imag) < 1e-12 ? 0 : z.imag;
    return Complex.polar(Math.pow(z.abs(), k), Math.atan2(im, z.real) * k);
}

/**
 * Raises a single-qubit unitary to a power, using the principal branch of each eigenvalue's logarithm.
 */
function matrixPower(m: Matrix, k: number): Matrix {
    let [a, b, c, d] = [m.cell(0, 0), m.cell(1, 0), m.cell(0, 1), m.cell(1, 1)];
    if (b.abs() < 1e-12 && c.abs() < 1e-12) {
        return Matrix.square(_principalPower(a, k), 0, 0, _principalPower(d, k));
    }
    let eigenvalues = Complex.rootsOfQuadratic(Complex.ONE, a.plus(d).neg(), a.times(d).minus(b.times(c)));
    if (eigenvalues.length < 2 || eigenvalues[0].minus(eigenvalues[1]).abs() < 1e-9) {
        // A unitary with a repeated eigenvalue is a multiple of the identity.
        return Matrix.identity(2).times(_principalPower(a, k));
    }
    // A unitary is normal, so its eigenvectors are orthogonal: m^k = sum of λ^k v v†.
    let result = Matrix.zero(2, 2);
    for (let lambda of eigenvalues) {
        let u = [b, lambda.minus(a)];
        let v = [lambda.minus(d), c];
        let [x, y] = u[0].abs() + u[1].abs() > v[0].abs() + v[1].abs() ? u : v;
        let norm = Math.sqrt(x.norm2() + y.norm2());
        let vec = Matrix.col(x.dividedBy(norm), y.dividedBy(norm));
        result = result.plus(vec.times(vec.adjoint()).times(_principalPower(lambda, k)));
    }
    return result;
}

function _close(a: Complex, b: Complex): boolean {
    return a.minus(b).abs() < EPSILON;
}

/**
 * @param exact Whether global phase counts.
 */
function matricesMatch(a: Matrix, b: Matrix, exact: boolean): boolean {
    if (a.width() !== b.width()) {
        return false;
    }
    let phase = Complex.ONE;
    if (!exact) {
        let best = 0;
        let n = a.width();
        for (let r = 0; r < n; r++) {
            for (let c = 0; c < n; c++) {
                if (b.cell(c, r).abs() > b.cell(best % n, Math.floor(best / n)).abs()) {
                    best = r * n + c;
                }
            }
        }
        let bc = b.cell(best % n, Math.floor(best / n));
        let ac = a.cell(best % n, Math.floor(best / n));
        if (ac.abs() < EPSILON) {
            return false;
        }
        phase = ac.dividedBy(bc);
        phase = phase.dividedBy(phase.abs());
    }
    return a.isApproximatelyEqualTo(b.times(phase), EPSILON);
}

/**
 * @param exact Whether the global phase has to match too, as it does under a control.
 * @returns One of QubitBoard's gates with this matrix, if there is one.
 */
function recognizeSingleQubit(m: Matrix, exact: boolean): NativeG | undefined {
    // Fixed gates read better than rotations, and an exact match better than one up to phase.
    let fixed = (phaseCounts: boolean) => FIXED_IDS.filter(id => builtInGate(id) !== undefined).map(id => native(id)).
        find(g => matricesMatch(m, nativeMatrix(g), phaseCounts));
    let rotation = (phaseCounts: boolean) => _rotationCandidates(m).
        find(g => matricesMatch(m, nativeMatrix(g), phaseCounts));
    return fixed(true) || (exact ? undefined : fixed(false)) || rotation(true) || (exact ? undefined : rotation(false));
}

/** @returns Formula gates that might have the matrix, with their angles read from it. */
function _rotationCandidates(m: Matrix): NativeG[] {
    let [a, b, c, d] = [m.cell(0, 0), m.cell(1, 0), m.cell(0, 1), m.cell(1, 1)];
    if (b.abs() < EPSILON && c.abs() < EPSILON) {
        return [
            native('Z^ft', numberArg(d.dividedBy(a).phase() / Math.PI, false, true)),
            native('Rzft', numberArg(d.dividedBy(a).phase(), true, true))
        ];
    }
    // Remove the global phase, leaving a matrix with determinant 1.
    let det = a.times(d).minus(b.times(c));
    let root = Complex.polar(1, det.phase() / 2);
    let [ra, rb, rc] = [a.dividedBy(root), b.dividedBy(root), c.dividedBy(root)];
    return [
        native('Rxft', numberArg(2 * Math.atan2(-rb.imag, ra.real), true, true)),
        native('Ryft', numberArg(2 * Math.atan2(rc.real, ra.real), true, true))
    ];
}

function _inverseNative(g: NativeG): NativeG {
    if (g.arg !== undefined) {
        return native(g.id, _negate(g.arg));
    }
    let inv = FIXED_INVERSES.get(g.id);
    return inv !== undefined ? native(inv) : g;
}

function inverseBox(box: Box): Box {
    if (box.inverse === undefined) {
        let name = box.name.endsWith('†') ? box.name.substring(0, box.name.length - 1) : box.name + '†';
        box.inverse = {name, qubits: box.qubits, ops: inverseOps(box.ops) as GateOp[], phase: -box.phase,
            inverse: box, standard: box.standard, size: box.size};
    }
    return box.inverse;
}

function inverseGate(g: G): G {
    switch (g.t) {
        case 'native':
            return _inverseNative(g);
        case 'matrix':
            return {t: 'matrix', matrix: g.matrix.adjoint(), name: g.name.endsWith('†') ?
                g.name.substring(0, g.name.length - 1) : g.name + '†'};
        case 'box':
            return {t: 'box', box: inverseBox(g.box)};
    }
}

function inverseOps<T extends Op>(ops: T[]): T[] {
    return ops.slice().reverse().map(op => op.kind === 'gate' ? {...op, gate: inverseGate(op.gate)} as T : op);
}

/**
 * @returns The gate raised to a power, or undefined when that needs its matrix.
 */
function powerOfNative(g: NativeG, k: number, kText: string): NativeG | undefined {
    if (g.arg !== undefined) {
        return native(g.id, _scale(g.arg, k, kText, g.id.startsWith('R')));
    }
    let asPower = FIXED_AS_POWER.get(g.id);
    if (asPower === undefined) {
        return undefined;
    }
    let [id, base] = asPower;
    let exponent = base * k;
    let text = base === 1 ? kText : formatTurns(exponent);
    return native(id, {value: exponent, text, src: text, fromSource: base === 1});
}

function sameControls(a: Map<number, string>, b: Map<number, string>): boolean {
    return a.size === b.size && [...a.entries()].every(([k, v]) => b.get(k) === v);
}

/**
 * A global phase under controls is a phase on the controls.
 */
function controlledPhaseOp(angle: Arg, controls: Map<number, string>, line: number): GateOp {
    let entries = [...controls.entries()];
    let on = entries.find(e => e[1] === CONTROL);
    let [wire, kind] = on !== undefined ? on : entries[0];
    let gate: G = kind === CONTROL ? native('Z^ft', angleToTurns(angle)) :
        {t: 'matrix', matrix: Matrix.square(Complex.polar(1, angle.value), 0, 0, 1), name: 'phase'};
    return {kind: 'gate', controls: new Map(entries.filter(e => e[0] !== wire)), targets: [wire], gate, line};
}

/**
 * @returns The matrix of a gate on its target qubits (bit i of the index is target i).
 */
function gateMatrix(g: G): Matrix {
    switch (g.t) {
        case 'native':
            return nativeMatrix(g);
        case 'matrix':
            return g.matrix;
        case 'box':
            return phased(opsUnitary(g.box.ops, g.box.qubits), g.box.phase);
    }
}

function _applyOp(state: Complex[], op: GateOp): Complex[] {
    let m = gateMatrix(op.gate);
    let k = op.targets.length;
    let targetMask = op.targets.reduce((acc, w) => acc | (1 << w), 0);
    let result = state.slice();
    for (let base = 0; base < state.length; base++) {
        if ((base & targetMask) !== 0) {
            continue;
        }
        let satisfied = [...op.controls.entries()].every(([w, kind]) => ((base >> w) & 1) === (kind === CONTROL ? 1 : 0));
        if (!satisfied) {
            continue;
        }
        let indices: number[] = [];
        for (let sub = 0; sub < 1 << k; sub++) {
            let idx = base;
            for (let j = 0; j < k; j++) {
                if ((sub >> j) & 1) {
                    idx |= 1 << op.targets[j];
                }
            }
            indices.push(idx);
        }
        for (let row = 0; row < 1 << k; row++) {
            let total = Complex.ZERO;
            for (let col = 0; col < 1 << k; col++) {
                total = total.plus(m.cell(col, row).times(state[indices[col]]));
            }
            result[indices[row]] = total;
        }
    }
    return result;
}

/**
 * @returns The unitary of a list of operations on `qubits` qubits (wire i is bit i).
 */
function opsUnitary(ops: GateOp[], qubits: number): Matrix {
    let size = 1 << qubits;
    let columns: Complex[][] = [];
    for (let i = 0; i < size; i++) {
        let state: Complex[] = Array.from({length: size}, (_, j) => j === i ? Complex.ONE : Complex.ZERO);
        for (let op of ops) {
            state = _applyOp(state, op);
        }
        columns.push(state);
    }
    return Matrix.generate(size, size, (r: number, c: number) => columns[c][r]);
}

/**
 * Finds the standard gate (possibly with controls) that a defined gate's unitary is.
 * @param exact Whether global phase counts.
 * @returns The gate and the controls on the other wires, 'identity' when it does nothing, or undefined.
 */
function recognizeControlled(u: Matrix, qubits: number, exact: boolean):
        {target: number, controls: Map<number, string>, gate: NativeG} | 'identity' | undefined {
    let size = 1 << qubits;
    // Qiskit's controlled gates have their target last.
    for (let t = qubits - 1; t >= 0; t--) {
        let bit = 1 << t;
        let isBlockDiagonal = true;
        for (let r = 0; r < size && isBlockDiagonal; r++) {
            for (let c = 0; c < size; c++) {
                if ((r ^ c) !== 0 && (r ^ c) !== bit && u.cell(c, r).abs() > EPSILON) {
                    isBlockDiagonal = false;
                    break;
                }
            }
        }
        if (!isBlockDiagonal) {
            continue;
        }

        let blocks: Array<{rest: number, m: Matrix}> = [];
        for (let rest = 0; rest < size; rest++) {
            if ((rest & bit) === 0) {
                let r1 = rest | bit;
                let m = Matrix.square(u.cell(rest, rest), u.cell(r1, rest), u.cell(rest, r1), u.cell(r1, r1));
                blocks.push({rest, m});
            }
        }
        let isScalar = (m: Matrix) => m.cell(1, 0).abs() < EPSILON && m.cell(0, 1).abs() < EPSILON &&
            _close(m.cell(0, 0), m.cell(1, 1));
        let scalars = blocks.filter(e => isScalar(e.m));
        let phase = exact || scalars.length === 0 ? Complex.ONE : scalars[0].m.cell(0, 0);
        if (scalars.length === 0 && !exact && qubits > 1) {
            continue;
        }
        let special = blocks.filter(e => !matricesMatch(e.m, Matrix.identity(2).times(phase), true));
        if (special.length === 0) {
            return 'identity';
        }
        if (special.length > 1) {
            continue;
        }
        let gate = recognizeSingleQubit(special[0].m.times(phase.conjugate()), exact || qubits > 1);
        if (gate === undefined) {
            continue;
        }
        let controls = new Map<number, string>();
        for (let w = 0; w < qubits; w++) {
            if (w !== t) {
                controls.set(w, ((special[0].rest >> w) & 1) === 1 ? CONTROL : ANTI_CONTROL);
            }
        }
        return {target: t, controls, gate};
    }
    return undefined;
}

export {
    ANTI_CONTROL,
    CONTROL,
    angleToTurns,
    controlledPhaseOp,
    formatNumber,
    gateMatrix,
    inverseOps,
    matricesMatch,
    matrixPower,
    native,
    nativeMatrix,
    numberArg,
    opsUnitary,
    phased,
    powerOfNative,
    recognizeControlled,
    recognizeSingleQubit,
    sameControls,
    u3Matrix
}
export type {Arg, Box, G, GateOp, NativeG, Op}

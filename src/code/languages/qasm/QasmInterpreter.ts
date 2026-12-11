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
 * Runs an OpenQASM program, turning it into a list of operations on QubitBoard's wires.
 *
 * Classical code runs while reading: loops are unrolled, subroutines inlined and constants computed. Conditions on
 * measurement results become controls on the measured wires, which QubitBoard treats as classical controls.
 */

import {CodeError} from "../../CodeError.js"
import {Config} from "../../../Config.js"
import {Matrix} from "../../../math/Matrix.js"
import {evalConstantFormula} from "../../CircuitCode.js"
import {lexQasm} from "./QasmLexer.js"
import type {Token} from "./QasmLexer.js"
import {parseQasm} from "./QasmParser.js"
import type {Expr, Modifier, Stmt} from "./QasmParser.js"
import {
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
} from "./QasmGates.js"
import type {Arg, Box, G, GateOp, NativeG, Op} from "./QasmGates.js"

const MAX_OPS = 10000;
const MAX_LOOP_ITERATIONS = 10000;
const MAX_CALL_DEPTH = 64;

/** A bit is known, or holds a measurement of a wire (valid while the wire is unchanged since). */
type Bit = 0 | 1 | {wire: number, version: number, name: string};

type Value =
    {k: 'num', v: number, isInt: boolean} |
    {k: 'bool', v: boolean} |
    {k: 'bits', bits: Bit[], scalar: boolean} |
    {k: 'qubits', wires: number[], scalar: boolean} |
    {k: 'list', items: number[]} |
    {k: 'none'};

interface Variable {
    value: Value;
    isConst: boolean;
    isInt: boolean;
}

type GateDef = Extract<Stmt, {k: 'gateDef'}>;
type SubDef = Extract<Stmt, {k: 'def'}>;

/** Where operations go: the program, or the inside of a modifier, condition or gate definition. */
interface Sink {
    ops: Op[];
    /** Global phase contributions, in radians. */
    phase: Arg[];
    /** Whether the operations depend on a measurement result. */
    conditional: boolean;
}

/** A condition on measurement results: true, false, or the controls under which it holds. */
type Condition = boolean | Map<number, string>;

class BreakSignal {}
class ContinueSignal {}
class EndSignal {}
class ReturnSignal {}

/** Gates of Qiskit's qelib1.inc that QubitBoard has no gate for, as definitions with their exact matrices. */
const LIBRARY_SOURCE = `
gate rzz(theta) a, b { cx a, b; rz(theta) b; cx a, b; }
gate rxx(theta) a, b { h a; h b; cx a, b; rz(theta) b; cx a, b; h a; h b; }
gate rccx a, b, c { h c; t c; cx b, c; tdg c; cx a, c; t c; cx b, c; tdg c; h c; }
gate rc3x a, b, c, d {
  h d; t d; cx c, d; tdg d; h d; cx a, d; t d; cx b, d; tdg d; cx a, d; t d; cx b, d; tdg d; h d; t d; cx c, d;
  tdg d; h d;
}
`;

let _libraryCache: {tokens: Token[], gates: Map<string, GateDef>} | undefined = undefined;
function _library(): {tokens: Token[], gates: Map<string, GateDef>} {
    if (_libraryCache === undefined) {
        let tokens = lexQasm(LIBRARY_SOURCE).tokens;
        let gates = new Map<string, GateDef>();
        for (let stmt of parseQasm(tokens, LIBRARY_SOURCE)) {
            if (stmt.k === 'gateDef') {
                gates.set(stmt.name, stmt);
            }
        }
        _libraryCache = {tokens, gates};
    }
    return _libraryCache;
}

/** Names of gates in standard libraries. A program's definition of one is shown as the standard gate it is. */
const STANDARD_NAMES = new Set([
    'x', 'y', 'z', 'h', 's', 'sdg', 't', 'tdg', 'sx', 'sxdg', 'rx', 'ry', 'rz', 'p', 'phase', 'u', 'u1', 'u2', 'u3', 'id',
    'cx', 'cy', 'cz', 'ch', 'cs', 'csdg', 'csx', 'ccx', 'ccz', 'c3x', 'c4x', 'c3sqrtx', 'c3sx', 'mcx', 'mcx_gray',
    'mcx_recursive', 'mcx_vchain', 'mcphase', 'mcp', 'mcu1', 'cp', 'cphase', 'cu1', 'cu3', 'cu', 'crx', 'cry', 'crz',
    'unitary'
]);

/** Standard gates: number of angles and of qubits. */
const STANDARD_GATES = new Map<string, [number, number]>([
    ['U', [3, 1]], ['CX', [0, 2]], ['gphase', [1, 0]], ['id', [0, 1]], ['u0', [1, 1]],
    ['x', [0, 1]], ['y', [0, 1]], ['z', [0, 1]], ['h', [0, 1]], ['s', [0, 1]], ['sdg', [0, 1]], ['t', [0, 1]],
    ['tdg', [0, 1]], ['sx', [0, 1]], ['sxdg', [0, 1]], ['rx', [1, 1]], ['ry', [1, 1]], ['rz', [1, 1]],
    ['p', [1, 1]], ['phase', [1, 1]], ['u1', [1, 1]], ['u2', [2, 1]], ['u3', [3, 1]], ['u', [3, 1]],
    ['cx', [0, 2]], ['cy', [0, 2]], ['cz', [0, 2]], ['ch', [0, 2]], ['cp', [1, 2]], ['cphase', [1, 2]],
    ['cu1', [1, 2]], ['crx', [1, 2]], ['cry', [1, 2]], ['crz', [1, 2]], ['csx', [0, 2]], ['cu', [4, 2]],
    ['cu3', [3, 2]], ['swap', [0, 2]], ['cswap', [0, 3]], ['ccx', [0, 3]], ['c3x', [0, 4]], ['c4x', [0, 5]],
    ['c3sqrtx', [0, 4]]
]);

const FIXED_NATIVES = new Map<string, string>([
    ['x', 'X'], ['y', 'Y'], ['z', 'Z'], ['h', 'H'], ['s', 'Z^½'], ['sdg', 'Z^-½'], ['t', 'Z^¼'], ['tdg', 'Z^-¼'],
    ['sx', 'X^½'], ['sxdg', 'X^-½']
]);

/** Controlled standard gates: name -> [number of controls, base gate]. */
const CONTROLLED_STANDARD = new Map<string, [number, string]>([
    ['CX', [1, 'x']], ['cx', [1, 'x']], ['cy', [1, 'y']], ['cz', [1, 'z']], ['ch', [1, 'h']], ['cp', [1, 'p']],
    ['cphase', [1, 'p']], ['cu1', [1, 'p']], ['crx', [1, 'rx']], ['cry', [1, 'ry']], ['crz', [1, 'rz']],
    ['csx', [1, 'sx']], ['ccx', [2, 'x']], ['c3x', [3, 'x']], ['c4x', [4, 'x']], ['c3sqrtx', [3, 'sx']],
    ['cswap', [1, 'swap']], ['cu', [1, 'cu']], ['cu3', [1, 'cu3']]
]);

/** QASM functions that have the same meaning in formula gates, with their formula names. */
const FORMULA_FUNCTIONS = new Map<string, string>([
    ['sin', 'sin'], ['cos', 'cos'], ['tan', 'tan'], ['exp', 'exp'], ['sqrt', 'sqrt'], ['ln', 'ln'], ['log', 'ln'],
    ['arcsin', 'asin'], ['arccos', 'acos'], ['arctan', 'atan'], ['asin', 'asin'], ['acos', 'acos'], ['atan', 'atan']
]);

const CONSTANTS = new Map<string, [number, string]>([
    ['pi', [Math.PI, 'pi']], ['π', [Math.PI, 'pi']], ['tau', [2 * Math.PI, '(2*pi)']], ['τ', [2 * Math.PI, '(2*pi)']],
    ['euler', [Math.E, 'e']], ['ℇ', [Math.E, 'e']]
]);

const MATH_FUNCTIONS = new Map<string, (...args: number[]) => number>([
    ['sin', Math.sin], ['cos', Math.cos], ['tan', Math.tan], ['exp', Math.exp], ['sqrt', Math.sqrt], ['ln', Math.log],
    ['log', Math.log], ['arcsin', Math.asin], ['arccos', Math.acos], ['arctan', Math.atan], ['asin', Math.asin],
    ['acos', Math.acos], ['atan', Math.atan], ['floor', Math.floor], ['ceiling', Math.ceil],
    ['mod', (a: number, b: number) => a - b * Math.floor(a / b)]
]);

/**
 * @returns A gate name without the decorations Qiskit adds to the names of gates it defines ("_mygate_44").
 */
function cleanGateName(name: string): string {
    let result = name.replace(/^_+/, '').replace(/_\d+$/, '');
    return result === '' ? name : result;
}

function wireName(wire: number): string {
    return `q[${wire}]`;
}

interface InterpretResult {
    ops: Op[];
    /** Total size of the declared qubit registers, or undefined when none was declared. */
    declaredQubits: number | undefined;
    writtenByQubitBoard: boolean;
}

class QasmInterpreter {
    private _source: string;
    private _tokens: Token[];
    private _version = 3;
    private _scopes: Array<Map<string, Variable>> = [new Map()];
    private _gates = new Map<string, GateDef>();
    private _libraryGates = _library().gates;
    private _subs = new Map<string, SubDef>();
    private _opaque = new Set<string>();
    private _boxes = new Map<string, Box>();
    private _sinks: Sink[] = [{ops: [], phase: [], conditional: false}];
    private _declaredQubits: number | undefined = undefined;
    private _usedWires = new Set<number>();
    private _defDepth = 0;
    private _callDepth = 0;
    private _opCount = 0;
    private _line = 0;
    /** Bumped whenever a gate changes a wire, so that conditions can tell when a measured wire has changed. */
    private _wireVersions = new Map<number, number>();
    /** Inside a gate or subroutine, which only see their arguments and global constants. */
    private _isolated = false;
    private _writtenByQubitBoard: boolean;

    constructor(source: string, tokens: Token[], writtenByQubitBoard: boolean) {
        this._source = source;
        this._tokens = tokens;
        this._writtenByQubitBoard = writtenByQubitBoard;
    }

    run(stmts: Stmt[]): Op[] {
        try {
            this._execBlock(stmts, false);
        } catch (ex) {
            if (ex instanceof BreakSignal || ex instanceof ContinueSignal) {
                throw new CodeError("'break' and 'continue' only work inside a loop.", this._line);
            }
            if (ex instanceof ReturnSignal) {
                throw new CodeError("'return' only works inside a subroutine.", this._line);
            }
            if (!(ex instanceof EndSignal)) {
                throw ex;
            }
        }
        let ops = finalizeOps(this._sinks[0].ops, true).ops;
        let gates = ops.filter(op => op.kind === 'gate' || op.kind === 'measure');
        if (gates.length > MAX_OPS) {
            this._line = gates[MAX_OPS].line;
            this._fail(`The program has more than ${MAX_OPS} gates, more than QubitBoard can show.`);
        }
        return ops;
    }

    get declaredQubits(): number | undefined {
        return this._declaredQubits;
    }

    private _fail(message: string): never {
        throw new CodeError(message, this._line);
    }

    private get _sink(): Sink {
        return this._sinks[this._sinks.length - 1];
    }

    private _lookup(name: string): Variable | undefined {
        for (let i = this._scopes.length - 1; i >= 0; i--) {
            let v = this._scopes[i].get(name);
            if (v !== undefined) {
                let isGlobal = i === 0 && this._scopes.length > 1;
                return this._isolated && isGlobal && (!v.isConst || v.value.k === 'qubits') ? undefined : v;
            }
        }
        return undefined;
    }

    private _declare(name: string, value: Value, isConst: boolean = false, isInt: boolean = false): void {
        let scope = this._scopes[this._scopes.length - 1];
        if (scope.has(name)) {
            this._fail(`'${name}' is declared twice.`);
        }
        scope.set(name, {value, isConst, isInt});
    }

    private _withScope<T>(scope: Map<string, Variable>, body: () => T, isolated: boolean = false): T {
        let saved = this._scopes;
        let savedIsolated = this._isolated;
        this._scopes = isolated ? [saved[0], scope] : [...saved, scope];
        this._isolated = this._isolated || isolated;
        try {
            return body();
        } finally {
            this._scopes = saved;
            this._isolated = savedIsolated;
        }
    }

    private _execBlock(stmts: Stmt[], newScope: boolean = true): void {
        if (newScope) {
            this._withScope(new Map(), () => this._execBlock(stmts, false));
            return;
        }
        for (let stmt of stmts) {
            this._exec(stmt);
        }
    }

    private _exec(stmt: Stmt): void {
        this._line = stmt.line;
        switch (stmt.k) {
            case 'version':
                this._version = stmt.version;
                return;
            case 'include':
                if (stmt.file !== 'stdgates.inc' && stmt.file !== 'qelib1.inc') {
                    this._fail(`QubitBoard can't read '${stmt.file}': ` +
                        'only "stdgates.inc" and "qelib1.inc" can be included.');
                }
                return;
            case 'qubitDecl':
                return this._declareQubits(stmt.name, stmt.size);
            case 'classicalDecl':
                return this._declareClassical(stmt);
            case 'let': {
                let value = this._eval(stmt.value);
                if (value.k !== 'qubits' && value.k !== 'bits') {
                    this._fail("'let' can only name qubits or bits.");
                }
                this._declare(stmt.name, value, true);
                return;
            }
            case 'gateDef':
                if (this._gates.has(stmt.name)) {
                    this._fail(`The gate '${stmt.name}' is defined twice.`);
                }
                this._gates.set(stmt.name, stmt);
                return;
            case 'opaque':
                this._opaque.add(stmt.name);
                return;
            case 'extern':
                return;
            case 'def':
                this._subs.set(stmt.name, stmt);
                return;
            case 'gateCall':
                return this._gateCall(stmt.modifiers, stmt.name, stmt.params, stmt.operands);
            case 'measure':
                return this._measure(stmt.source, stmt.target);
            case 'reset':
                if (this._defDepth > 0) {
                    this._fail("A gate definition can't reset qubits.");
                }
                for (let operand of stmt.operands) {
                    for (let wire of this._qubits(operand).wires) {
                        if (this._usedWires.has(wire)) {
                            this._fail(`QubitBoard can't reset ${wireName(wire)} after it has been used: ` +
                                "it can't reuse qubits.");
                        }
                    }
                }
                return;
            case 'barrier': {
                let wires = stmt.operands.length === 0 ? undefined :
                    ([] as number[]).concat(...stmt.operands.map(e => this._qubits(e).wires));
                this._emit({kind: 'barrier', wires, line: stmt.line});
                return;
            }
            case 'box':
                return this._execBlock(stmt.body);
            case 'assign':
                return this._assign(stmt.target, stmt.op, stmt.value);
            case 'if':
                return this._if(stmt.cond, stmt.then, stmt.else);
            case 'for':
                return this._for(stmt.varName, stmt.values, stmt.body);
            case 'while':
                return this._while(stmt.cond, stmt.body);
            case 'switch': {
                let v = this._number(stmt.value);
                let match = stmt.cases.find(c => c.values.some(e => this._number(e) === v));
                let body = match !== undefined ? match.body : stmt.default;
                if (body !== undefined) {
                    this._execBlock(body);
                }
                return;
            }
            case 'break':
                throw new BreakSignal();
            case 'continue':
                throw new ContinueSignal();
            case 'end':
                throw new EndSignal();
            case 'return':
                if (stmt.value !== undefined) {
                    this._fail("QubitBoard can't use the value a subroutine returns.");
                }
                throw new ReturnSignal();
            case 'qb':
                this._emit({kind: 'qb', text: stmt.text, line: stmt.line});
                return;
            case 'ignore':
                return;
            case 'unsupported':
                this._fail(stmt.what);
        }
    }

    private _declareQubits(name: string, sizeExpr: Expr | undefined): void {
        let size = sizeExpr === undefined ? 1 : this._number(sizeExpr);
        if (!Number.isInteger(size) || size < 1) {
            this._fail(`The register '${name}' needs at least one qubit.`);
        }
        let offset = this._declaredQubits || 0;
        if (offset + size > Config.MAX_WIRE_COUNT) {
            this._fail(`QubitBoard supports at most ${Config.MAX_WIRE_COUNT} qubits.`);
        }
        this._declaredQubits = offset + size;
        let wires = Array.from({length: size}, (_, i) => offset + i);
        this._declare(name, {k: 'qubits', wires, scalar: sizeExpr === undefined}, true);
    }

    private _declareClassical(stmt: Extract<Stmt, {k: 'classicalDecl'}>): void {
        let {type, name, init} = stmt;
        if (stmt.io === 'input') {
            this._fail(`QubitBoard needs a value for the input '${name}'. ` +
                `Replace the line with, e.g., '${type.text} ${name} = 0.5;'.`);
        }
        switch (type.name) {
            case 'bit': {
                let size = stmt.size === undefined ? 1 : this._number(stmt.size);
                if (!Number.isInteger(size) || size < 1) {
                    this._fail(`The register '${name}' needs at least one bit.`);
                }
                let value: Value = {k: 'bits', bits: new Array<Bit>(size).fill(0), scalar: stmt.size === undefined};
                this._declare(name, value, stmt.isConst);
                if (init !== undefined) {
                    if (init.k === 'measure') {
                        this._measure(init.arg, {k: 'id', name, span: init.span});
                    } else {
                        this._storeBits(value.bits, this._eval(init));
                    }
                }
                return;
            }
            case 'complex':
                this._fail("QubitBoard can't use complex numbers.");
                return;
            case 'duration':
            case 'stretch':
                this._declare(name, {k: 'none'});
                return;
            case 'bool':
                this._declare(name, {k: 'bool', v: init === undefined ? false : this._bool(init)}, stmt.isConst);
                return;
            default: {
                let isInt = type.name === 'int' || type.name === 'uint';
                let v = init === undefined ? 0 : this._number(init);
                if (isInt) {
                    v = Math.trunc(v);
                }
                this._declare(name, {k: 'num', v, isInt}, stmt.isConst, isInt);
            }
        }
    }

    private _storeBits(bits: Bit[], value: Value): void {
        if (value.k === 'bits') {
            for (let i = 0; i < bits.length; i++) {
                bits[i] = i < value.bits.length ? value.bits[i] : 0;
            }
            return;
        }
        let n = this._toNumber(value);
        for (let i = 0; i < bits.length; i++) {
            bits[i] = (Math.floor(n / Math.pow(2, i)) % 2) as 0 | 1;
        }
    }

    private _assign(target: Expr, op: string, valueExpr: Expr): void {
        if (this._sink.conditional) {
            this._fail("QubitBoard can't change classical values inside a condition on a measurement.");
        }
        let name = target.k === 'id' ? target.name : target.k === 'index' && target.target.k === 'id' ?
            target.target.name : undefined;
        let variable = name === undefined ? undefined : this._lookup(name);
        if (variable === undefined) {
            this._fail(name === undefined ? `Can't assign to '${this._sourceText(target)}'.` : `Unknown name '${name}'.`);
        }
        if (variable.isConst) {
            this._fail(`'${name}' is a constant.`);
        }
        let value = this._eval(valueExpr);
        if (op !== '=') {
            value = this._binaryValue(op.substring(0, op.length - 1), variable.value, value);
        }
        if (variable.value.k === 'bits') {
            let cells = target.k === 'index' ? this._indexBits(target).map(i => i) : variable.value.bits.map((_, i) => i);
            let bits = variable.value.bits;
            let tmp = new Array<Bit>(cells.length).fill(0);
            this._storeBits(tmp, value);
            cells.forEach((cell, i) => bits[cell] = tmp[i]);
            return;
        }
        if (target.k !== 'id') {
            this._fail(`Can't assign to '${this._sourceText(target)}'.`);
        }
        if (variable.value.k === 'bool') {
            variable.value = {k: 'bool', v: this._truthy(value)};
        } else if (variable.value.k === 'num') {
            let v = this._toNumber(value);
            variable.value = {k: 'num', v: variable.isInt ? Math.trunc(v) : v, isInt: variable.isInt};
        } else {
            this._fail(`Can't assign to '${name}'.`);
        }
    }

    /** @returns The bit indices an indexed bit register refers to. */
    private _indexBits(target: Extract<Expr, {k: 'index'}>): number[] {
        let base = this._eval(target.target);
        if (base.k !== 'bits') {
            this._fail(`'${this._sourceText(target.target)}' isn't a bit register.`);
        }
        return this._indices(target.index, base.bits.length, this._sourceText(target.target), 'bits');
    }

    private _if(condExpr: Expr, then: Stmt[], elseBody: Stmt[] | undefined): void {
        let cond = this._condition(condExpr);
        if (typeof cond === 'boolean') {
            if (cond) {
                this._execBlock(then);
            } else if (elseBody !== undefined) {
                this._execBlock(elseBody);
            }
            return;
        }
        let line = this._line;
        this._nested(cond, (ops, phase) => ({ops, phase}), () => this._execBlock(then), true);
        if (elseBody !== undefined) {
            this._line = line;
            if (cond.size !== 1) {
                this._fail("QubitBoard can't use 'else' after a condition on more than one measured bit.");
            }
            let [[wire, kind]] = [...cond.entries()];
            let inverted = new Map([[wire, kind === CONTROL ? ANTI_CONTROL : CONTROL]]);
            this._nested(inverted, (ops, phase) => ({ops, phase}), () => this._execBlock(elseBody), true);
        }
    }

    private _loopBody(varName: string | undefined, value: number, body: Stmt[]): boolean {
        let scope = new Map<string, Variable>();
        if (varName !== undefined) {
            scope.set(varName, {value: {k: 'num', v: value, isInt: true}, isConst: false, isInt: true});
        }
        try {
            this._withScope(scope, () => this._execBlock(body, false));
        } catch (ex) {
            if (ex instanceof BreakSignal) {
                return false;
            }
            if (!(ex instanceof ContinueSignal)) {
                throw ex;
            }
        }
        return true;
    }

    private _for(varName: string, valuesExpr: Expr, body: Stmt[]): void {
        let values = this._eval(valuesExpr);
        let items: number[];
        if (values.k === 'list') {
            items = values.items;
        } else if (values.k === 'bits') {
            items = values.bits.map(b => typeof b === 'number' ? b :
                this._fail("QubitBoard can't loop over measurement results."));
        } else {
            return this._fail(`Can't loop over '${this._sourceText(valuesExpr)}'.`);
        }
        if (items.length > MAX_LOOP_ITERATIONS) {
            this._fail(`The loop runs ${items.length} times, more than QubitBoard can show.`);
        }
        for (let v of items) {
            if (!this._loopBody(varName, v, body)) {
                break;
            }
        }
    }

    private _while(condExpr: Expr, body: Stmt[]): void {
        let line = this._line;
        for (let i = 0; ; i++) {
            this._line = line;
            let cond = this._condition(condExpr);
            if (typeof cond !== 'boolean') {
                this._fail("QubitBoard can't repeat gates until a measurement result changes.");
            }
            if (!cond) {
                return;
            }
            if (i >= MAX_LOOP_ITERATIONS) {
                this._fail(`The while loop didn't stop after ${MAX_LOOP_ITERATIONS} times around.`);
            }
            if (!this._loopBody(undefined, 0, body)) {
                return;
            }
        }
    }

    private _emit(op: Op): void {
        if (op.kind === 'gate' || op.kind === 'measure') {
            this._opCount++;
            if (this._opCount > MAX_OPS) {
                this._fail(`The program has more than ${MAX_OPS} gates, more than QubitBoard can show.`);
            }
        }
        this._sink.ops.push(op);
    }

    /**
     * Runs `body` with its operations collected separately, transforms them, then adds them with extra controls.
     */
    private _nested(
            controls: Map<number, string>,
            transform: (ops: Op[], phase: number) => {ops: Op[], phase: number},
            body: () => void,
            conditional: boolean = false): void {
        let before = this._opCount;
        let parent = this._sink;
        let sink: Sink = {ops: [], phase: [], conditional: parent.conditional || conditional};
        this._sinks.push(sink);
        let line = this._line;
        try {
            body();
        } finally {
            this._sinks.pop();
        }
        this._line = line;
        let rawPhase = sink.phase.reduce((a, e) => a + e.value, 0);
        let {ops, phase} = transform(sink.ops, rawPhase);
        this._countOps(ops.length - (this._opCount - before));
        let phaseArg = phase === rawPhase && sink.phase.length === 1 ? sink.phase[0] : numberArg(phase, true);
        for (let op of ops) {
            if (op.kind === 'measure' && controls.size > 0) {
                this._line = op.line;
                this._fail("QubitBoard can't measure inside a condition or under a control.");
            }
            if (op.kind !== 'gate' || controls.size === 0) {
                parent.ops.push(op);
                continue;
            }
            let merged = new Map(op.controls);
            let contradictory = false;
            for (let [wire, kind] of controls.entries()) {
                if (op.targets.indexOf(wire) !== -1) {
                    this._line = op.line;
                    this._fail(conditional ?
                        `QubitBoard can't change ${wireName(wire)} depending on its own measurement.` :
                        `${wireName(wire)} is used more than once in a controlled gate.`);
                }
                let existing = merged.get(wire);
                if (existing !== undefined && existing !== kind) {
                    contradictory = true;
                }
                merged.set(wire, kind);
            }
            if (!contradictory) {
                parent.ops.push({...op, controls: merged});
            }
        }
        if (Math.abs(phase) > 1e-12) {
            if (controls.size === 0) {
                parent.phase.push(phaseArg);
            } else {
                parent.ops.push(controlledPhaseOp(phaseArg, controls, this._line));
            }
        }
    }

    /** Counts operations that didn't go through _emit, such as repeats. */
    private _countOps(added: number): void {
        this._opCount += Math.max(0, added);
        if (this._opCount > MAX_OPS) {
            this._fail(`The program has more than ${MAX_OPS} gates, more than QubitBoard can show.`);
        }
    }

    private _measure(sourceExpr: Expr, targetExpr: Expr | undefined): void {
        if (this._sink.conditional) {
            this._fail("QubitBoard can't measure inside a condition on a measurement.");
        }
        if (this._defDepth > 0) {
            this._fail("A gate definition can't measure qubits.");
        }
        let wires = this._qubits(sourceExpr).wires;
        let cells: Array<{bits: Bit[], index: number}> = [];
        let bitsName = '';
        if (targetExpr !== undefined) {
            let name = targetExpr.k === 'id' ? targetExpr.name :
                targetExpr.k === 'index' && targetExpr.target.k === 'id' ? targetExpr.target.name : undefined;
            let variable = name === undefined ? undefined : this._lookup(name);
            if (variable === undefined || variable.value.k !== 'bits') {
                this._fail(`Expected a bit register but found '${this._sourceText(targetExpr)}'.`);
            }
            let bits = variable.value.bits;
            bitsName = this._sourceText(targetExpr);
            let indices = targetExpr.k === 'index' ? this._indexBits(targetExpr) : bits.map((_, i) => i);
            if (indices.length !== wires.length) {
                this._fail(`Can't measure ${wires.length} qubit(s) into ${indices.length} bit(s).`);
            }
            cells = indices.map(index => ({bits, index}));
        }
        wires.forEach((wire, i) => {
            this._usedWires.add(wire);
            this._emit({kind: 'measure', wire, line: this._line});
            if (cells.length > 0) {
                cells[i].bits[cells[i].index] = {wire, version: this._wireVersions.get(wire) || 0, name: bitsName};
            }
        });
    }

    private _gateCall(modifiers: Modifier[], name: string, paramExprs: Expr[] | undefined, operandExprs: Expr[]): void {
        if (this._subs.has(name) && modifiers.length === 0 && operandExprs.length === 0) {
            this._callSub(this._subs.get(name)!, paramExprs || []);
            return;
        }
        if (this._subs.has(name)) {
            this._fail(`'${name}' is a subroutine: call it like ${name}(...);`);
        }

        let args = (paramExprs || []).map(e => this._arg(e));
        let operands = operandExprs.map(e => this._qubits(e));
        let sizes = operands.filter(e => !e.scalar).map(e => e.wires.length);
        if (sizes.some(e => e !== sizes[0])) {
            this._fail(`The registers in '${name}' have different sizes.`);
        }
        let count = sizes.length === 0 ? 1 : sizes[0];
        for (let j = 0; j < count; j++) {
            let wires = operands.map(e => e.scalar ? e.wires[0] : e.wires[j]);
            let seen = new Set<number>();
            wires.forEach((w, i) => {
                if (seen.has(w)) {
                    let what = this._defDepth > 0 && operands[i].scalar ?
                        `'${this._sourceText(operandExprs[i])}'` : wireName(w);
                    this._fail(`${what} is used more than once in '${name}'.`);
                }
                seen.add(w);
            });
            if (this._defDepth === 0 && name !== 'barrier') {
                wires.forEach(w => this._usedWires.add(w));
            }
            this._applyModified(modifiers, 0, name, args, wires);
        }
    }

    private _applyModified(modifiers: Modifier[], i: number, name: string, args: Arg[], wires: number[]): void {
        if (i === modifiers.length) {
            this._applyBase(name, args, wires);
            return;
        }
        let m = modifiers[i];
        let rest = () => this._applyModified(modifiers, i + 1, name, args, wires);
        switch (m.kind) {
            case 'ctrl':
            case 'negctrl': {
                let n = m.arg === undefined ? 1 : this._number(m.arg);
                if (!Number.isInteger(n) || n < 1) {
                    this._fail(`'${m.kind}(${this._sourceText(m.arg!)})' needs a positive whole number.`);
                }
                if (wires.length < n) {
                    this._fail(`'${name}' needs more qubits for its controls.`);
                }
                let controls = new Map(wires.slice(0, n).map(w => [w, m.kind === 'ctrl' ? CONTROL : ANTI_CONTROL]));
                this._nested(controls, (ops, phase) => ({ops, phase}),
                    () => this._applyModified(modifiers, i + 1, name, args, wires.slice(n)));
                return;
            }
            case 'inv':
                if (m.arg !== undefined) {
                    this._fail("'inv' doesn't take an argument.");
                }
                this._nested(new Map(), (ops, phase) => ({ops: inverseOps(ops), phase: -phase}), rest);
                return;
            case 'pow': {
                if (m.arg === undefined) {
                    this._fail("'pow' needs an exponent, like pow(2).");
                }
                let k = this._arg(m.arg);
                let line = this._line;
                if (Number.isInteger(k.value)) {
                    this._nested(new Map(), (ops, phase) => {
                        this._line = line;
                        if (ops.length * Math.abs(k.value) > MAX_OPS) {
                            this._fail(`The program has more than ${MAX_OPS} gates, more than QubitBoard can show.`);
                        }
                        let unit = k.value < 0 ? inverseOps(ops) : ops;
                        let result: Op[] = [];
                        for (let r = 0; r < Math.abs(k.value); r++) {
                            result.push(...unit);
                        }
                        return {ops: result, phase: phase * k.value};
                    }, rest);
                } else {
                    this._nested(new Map(), (ops, phase) => {
                        this._line = line;
                        return {ops: [this._fractionalPower(ops, phase, k, name)], phase: 0};
                    }, rest);
                }
                return;
            }
        }
    }

    private _fractionalPower(ops: Op[], phase: number, k: Arg, name: string): GateOp {
        let gates = ops.filter(e => e.kind === 'gate') as GateOp[];
        let fail = (): never => this._fail(
            `QubitBoard can't raise '${name}' to the power ${k.src}: only single-qubit gates have fractional powers.`);
        if (gates.length !== ops.length || gates.length === 0) {
            return fail();
        }
        if (gates.length === 1 && Math.abs(phase) < 1e-12) {
            let op = gates[0];
            if (op.gate.t === 'native') {
                let p = powerOfNative(op.gate, k.value, k.text);
                if (p !== undefined) {
                    return {...op, gate: p};
                }
            }
        }
        let wire = gates[0].targets[0];
        if (gates.some(e => e.targets.length !== 1 || e.targets[0] !== wire ||
                !sameControls(e.controls, gates[0].controls))) {
            return fail();
        }
        let m = Matrix.identity(2);
        for (let op of gates) {
            m = gateMatrix(op.gate).times(m);
        }
        let powered = matrixPower(phased(m, phase), k.value);
        return {kind: 'gate', controls: gates[0].controls, targets: [wire],
            gate: {t: 'matrix', matrix: powered, name: `${name}^${k.src}`}, line: this._line};
    }

    private _gateOp(controls: number[], targets: number[], gate: G): void {
        if (this._defDepth === 0) {
            targets.forEach(w => this._wireVersions.set(w, (this._wireVersions.get(w) || 0) + 1));
        }
        this._emit({kind: 'gate', controls: new Map(controls.map(w => [w, CONTROL])), targets, gate, line: this._line});
    }

    private _applyBase(name: string, args: Arg[], wires: number[]): void {
        let def = this._gates.get(name);
        if (def === undefined && !STANDARD_GATES.has(name)) {
            def = this._libraryGates.get(name);
        }
        if (def !== undefined) {
            this._checkArity(name, args, wires, def.params.length, def.qubits.length);
            this._applyDefined(def, args, wires);
            return;
        }
        if (this._opaque.has(name)) {
            this._fail(`'${name}' is declared opaque, so QubitBoard doesn't know what it does.`);
        }
        let signature = STANDARD_GATES.get(name);
        if (signature === undefined) {
            this._fail(`Unknown gate '${name}'.`);
        }
        let [paramCount, qubitCount] = signature;
        if (name === 'gphase') {
            this._checkArity(name, args, [], paramCount, 0);
            this._sink.phase.push(args[0]);
            return;
        }
        this._checkArity(name, args, wires, paramCount, qubitCount);
        let v = args.map(e => e.value);
        switch (name) {
            case 'id':
            case 'u0':
                return;
            // Matrix gates are labeled with the gate's name only: its arguments would make the label unreadably small.
            case 'U':
                return this._gateOp([], wires, {t: 'matrix', matrix: phased(u3Matrix(v[0], v[1], v[2]), v[0] / 2), name});
            case 'u2':
                return this._gateOp([], wires, {t: 'matrix',
                    matrix: phased(u3Matrix(Math.PI / 2, v[0], v[1]), -(v[0] + v[1]) / 2), name});
            case 'u3':
            case 'u':
                return this._gateOp([], wires, {t: 'matrix',
                    matrix: phased(u3Matrix(v[0], v[1], v[2]), -(v[1] + v[2]) / 2), name});
            case 'swap':
                return this._gateOp([], wires, native('Swap'));
        }
        let controlled = CONTROLLED_STANDARD.get(name);
        if (controlled !== undefined) {
            let [n, base] = controlled;
            let controls = wires.slice(0, n);
            let targets = wires.slice(n);
            if (base === 'swap') {
                return this._gateOp(controls, targets, native('Swap'));
            }
            if (base === 'cu') {
                return this._gateOp(controls, targets, {t: 'matrix', matrix: phased(u3Matrix(v[0], v[1], v[2]), v[3]),
                    name: 'u'});
            }
            if (base === 'cu3') {
                return this._gateOp(controls, targets, {t: 'matrix', matrix: u3Matrix(v[0], v[1], v[2]), name: 'u3'});
            }
            return this._gateOp(controls, targets, this._simpleGate(base, args));
        }
        this._gateOp([], wires, this._simpleGate(name, args));
    }

    /** @returns The QubitBoard gate for a standard single-qubit gate that isn't controlled. */
    private _simpleGate(name: string, args: Arg[]): NativeG {
        let fixed = FIXED_NATIVES.get(name);
        if (fixed !== undefined) {
            return native(fixed);
        }
        switch (name) {
            case 'rx':
                return native('Rxft', args[0]);
            case 'ry':
                return native('Ryft', args[0]);
            case 'rz':
                return native('Rzft', args[0]);
            default:
                return native('Z^ft', angleToTurns(args[0]));
        }
    }

    private _checkArity(name: string, args: Arg[], wires: number[], paramCount: number, qubitCount: number): void {
        if (args.length !== paramCount) {
            this._fail(`'${name}' takes ${paramCount === 0 ? 'no' : paramCount} angle${paramCount === 1 ? '' : 's'} ` +
                `but got ${args.length}.`);
        }
        if (wires.length !== qubitCount && name !== 'gphase') {
            this._fail(`'${name}' needs ${qubitCount} qubit(s) but got ${wires.length}.`);
        }
    }

    private _applyDefined(def: GateDef, args: Arg[], wires: number[]): void {
        let key = `${def.name}(${args.map(e => e.value).join(',')})`;
        let box = this._boxes.get(key);
        if (box === undefined) {
            box = this._evaluateDefinition(def, args);
            this._boxes.set(key, box);
        }
        this._gateOp([], wires, {t: 'box', box});
    }

    private _evaluateDefinition(def: GateDef, args: Arg[]): Box {
        if (this._callDepth >= MAX_CALL_DEPTH) {
            this._fail(`The gate '${def.name}' uses itself.`);
        }
        let scope = new Map<string, Variable>();
        def.params.forEach((p, i) => scope.set(p, {value: {k: 'num', v: args[i].value, isInt: false}, isConst: true,
            isInt: false}));
        def.qubits.forEach((q, i) => scope.set(q, {value: {k: 'qubits', wires: [i], scalar: true}, isConst: true,
            isInt: false}));
        let sink: Sink = {ops: [], phase: [], conditional: false};
        let line = this._line;
        // Expressions refer to tokens of the code they came from: the program or the gate library.
        let saved = {source: this._source, tokens: this._tokens};
        if (this._libraryGates.get(def.name) === def) {
            this._source = LIBRARY_SOURCE;
            this._tokens = _library().tokens;
        }
        this._sinks.push(sink);
        this._defDepth++;
        this._callDepth++;
        try {
            this._withScope(scope, () => this._execBlock(def.body, false), true);
        } finally {
            this._sinks.pop();
            this._defDepth--;
            this._callDepth--;
            this._source = saved.source;
            this._tokens = saved.tokens;
        }
        this._line = line;
        let gates = sink.ops.filter(e => e.kind === 'gate') as GateOp[];
        let {ops, phase} = finalizeOps(gates, true);
        let cleaned = cleanGateName(def.name);
        let name = args.length === 0 ? cleaned : `${cleaned}(${args.map(e => e.src).join(', ')})`;
        let size = ops.reduce((n, op) => n + (op.kind === 'gate' && op.gate.t === 'box' ? op.gate.box.size : 1), 0);
        if (size > MAX_OPS) {
            this._fail(`The gate '${def.name}' holds more than ${MAX_OPS} gates, more than QubitBoard can show.`);
        }
        return {
            name,
            qubits: def.qubits.length,
            ops: ops as GateOp[],
            phase: sink.phase.reduce((a, e) => a + e.value, 0) + phase,
            inverse: undefined,
            standard: STANDARD_NAMES.has(cleaned) && !this._libraryGates.has(def.name),
            size
        };
    }

    private _callSub(sub: SubDef, argExprs: Expr[]): void {
        if (argExprs.length !== sub.args.length) {
            this._fail(`'${sub.name}' takes ${sub.args.length} argument(s) but got ${argExprs.length}.`);
        }
        if (this._callDepth >= MAX_CALL_DEPTH) {
            this._fail(`The subroutine '${sub.name}' calls itself too many times.`);
        }
        let scope = new Map<string, Variable>();
        sub.args.forEach((a, i) => {
            let value = a.isQubit ? this._qubits(argExprs[i]) : this._eval(argExprs[i]);
            scope.set(a.name, {value, isConst: a.isQubit, isInt: value.k === 'num' && value.isInt});
        });
        let line = this._line;
        this._callDepth++;
        try {
            this._withScope(scope, () => this._execBlock(sub.body, false), true);
        } catch (ex) {
            if (!(ex instanceof ReturnSignal)) {
                throw ex;
            }
        } finally {
            this._callDepth--;
        }
        this._line = line;
    }

    private _sourceText(e: Expr): string {
        let first = this._tokens[e.span.first];
        let last = this._tokens[e.span.last];
        return this._source.substring(first.start, last.end);
    }

    /**
     * @returns The expression as a formula gate formula, if it's a constant that formulas can write.
     */
    private _formulaText(e: Expr, value: number): string | undefined {
        let parts: string[] = [];
        for (let i = e.span.first; i <= e.span.last; i++) {
            let t = this._tokens[i];
            if (i > e.span.first) {
                parts.push(this._source.substring(this._tokens[i - 1].end, t.start));
            }
            let next = this._tokens[i + 1];
            if (t.kind === 'num' && /^[0-9.]/.test(t.text) && !/^0[xXbBoO]/.test(t.text)) {
                parts.push(t.text.replace(/_/g, ''));
            } else if (t.kind === 'id' && CONSTANTS.has(t.text) && this._lookup(t.text) === undefined) {
                parts.push(CONSTANTS.get(t.text)![1]);
            } else if (t.kind === 'id' && FORMULA_FUNCTIONS.has(t.text) && next !== undefined && next.text === '(') {
                parts.push(FORMULA_FUNCTIONS.get(t.text)!);
            } else if (t.kind === 'op' && ['+', '-', '*', '/', '(', ')'].indexOf(t.text) !== -1) {
                parts.push(t.text);
            } else if (t.kind === 'op' && (t.text === '**' || t.text === '^' && this._version < 3)) {
                parts.push('^');
            } else {
                return undefined;
            }
        }
        let text = parts.join('').trim();
        let check = evalConstantFormula(text);
        if (check === undefined || Math.abs(check - value) > 1e-9 * Math.max(1, Math.abs(value))) {
            return undefined;
        }
        return text;
    }

    private _arg(e: Expr): Arg {
        let v = this._eval(e);
        if (v.k !== 'num' && v.k !== 'bool') {
            this._fail(`Expected an angle but found '${this._sourceText(e)}'.`);
        }
        let value = this._toNumber(v, e);
        if (e.k === 'num' && !e.isInt && !this._writtenByQubitBoard) {
            // Exporters write floats in full, like 1.1199999999999999 for 1.12.
            let short = formatNumber(value);
            if (Math.abs(Number(short) - value) < 1e-12 * Math.max(1, Math.abs(value))) {
                return {value, text: short, src: short, fromSource: true};
            }
        }
        let text = this._formulaText(e, value);
        if (text === undefined) {
            return numberArg(value, true);
        }
        return {value, text, src: this._sourceText(e), fromSource: true};
    }

    private _number(e: Expr): number {
        return this._toNumber(this._eval(e), e);
    }

    private _bool(e: Expr): boolean {
        return this._truthy(this._eval(e), e);
    }

    private _toNumber(v: Value, e: Expr | undefined = undefined): number {
        switch (v.k) {
            case 'num':
                return v.v;
            case 'bool':
                return v.v ? 1 : 0;
            case 'bits':
                return v.bits.reduce((acc: number, b, i) => {
                    if (typeof b !== 'number') {
                        return this._fail("QubitBoard can't compute with measurement results.");
                    }
                    return acc + b * Math.pow(2, i);
                }, 0);
        }
        return this._fail(e === undefined ? 'Expected a number.' :
            `Expected a number but found '${this._sourceText(e)}'.`);
    }

    private _truthy(v: Value, e: Expr | undefined = undefined): boolean {
        return v.k === 'bool' ? v.v : this._toNumber(v, e) !== 0;
    }

    /** @returns The wires an operand refers to. */
    private _qubits(e: Expr): {k: 'qubits', wires: number[], scalar: boolean} {
        let root = e.k === 'index' && e.target.k === 'id' ? e.target : e;
        if (root.k === 'id' && this._lookup(root.name) === undefined) {
            if (this._declaredQubits === undefined && root.name === 'q') {
                // Allow skipping the declaration: 'q' is then as large as it needs to be.
                let wires = Array.from({length: Config.MAX_WIRE_COUNT}, (_, i) => i);
                this._scopes[0].set('q', {value: {k: 'qubits', wires, scalar: false}, isConst: true, isInt: false});
            } else {
                this._fail(`Unknown qubit register '${root.name}'. Declare it with 'qubit[n] ${root.name};'.`);
            }
        }
        let v = this._eval(e);
        if (v.k !== 'qubits') {
            return this._fail(`Expected a qubit like 'q[0]' but found '${this._sourceText(e)}'.`);
        }
        return v;
    }

    private _indices(items: Expr[], size: number, name: string, what: string): number[] {
        if (items.length !== 1) {
            this._fail(`'${name}' has only one dimension.`);
        }
        let item = items[0];
        let raw: number[];
        if (item.k === 'range') {
            raw = this._range(item, size);
        } else {
            let v = this._eval(item);
            raw = v.k === 'list' ? v.items : [this._toNumber(v, item)];
        }
        return raw.map(i => {
            let j = i < 0 ? size + i : i;
            if (!Number.isInteger(j) || j < 0 || j >= size) {
                this._fail(`${name}[${i}] is out of range: '${name}' has ${size} ${what}.`);
            }
            return j;
        });
    }

    private _range(e: Extract<Expr, {k: 'range'}>, size: number | undefined): number[] {
        let resolve = (x: Expr) => {
            let n = this._number(x);
            return size !== undefined && n < 0 ? size + n : n;
        };
        let start = resolve(e.start);
        let stop = resolve(e.stop);
        let step = e.step === undefined ? 1 : this._number(e.step);
        if (step === 0 || !Number.isInteger(start) || !Number.isInteger(stop) || !Number.isInteger(step)) {
            this._fail(`'${this._sourceText(e)}' isn't a valid range.`);
        }
        let count = Math.floor((stop - start) / step) + 1;
        if (count > MAX_LOOP_ITERATIONS) {
            this._fail(`The range '${this._sourceText(e)}' has ${count} values, more than QubitBoard can show.`);
        }
        return Array.from({length: Math.max(0, count)}, (_, i) => start + i * step);
    }

    private _eval(e: Expr): Value {
        switch (e.k) {
            case 'num':
                return {k: 'num', v: e.value, isInt: e.isInt};
            case 'dur':
                return {k: 'none'};
            case 'str': {
                let digits = e.value.replace(/_/g, '');
                if (!/^[01]*$/.test(digits)) {
                    return this._fail(`Expected bits like "0101" but found "${e.value}".`);
                }
                let bits = digits.split('').reverse().map(c => (c === '1' ? 1 : 0) as Bit);
                return {k: 'bits', bits, scalar: false};
            }
            case 'id': {
                let v = this._lookup(e.name);
                if (v !== undefined) {
                    return v.value;
                }
                let c = CONSTANTS.get(e.name);
                if (c !== undefined) {
                    return {k: 'num', v: c[0], isInt: false};
                }
                if (e.name === 'true' || e.name === 'false') {
                    return {k: 'bool', v: e.name === 'true'};
                }
                return this._fail(`Unknown name '${e.name}'.`);
            }
            case 'hwq':
                if (e.index >= Config.MAX_WIRE_COUNT) {
                    this._fail(`QubitBoard supports at most ${Config.MAX_WIRE_COUNT} qubits.`);
                }
                return {k: 'qubits', wires: [e.index], scalar: true};
            case 'unary': {
                let v = this._eval(e.arg);
                switch (e.op) {
                    case '-':
                        return {k: 'num', v: -this._toNumber(v, e.arg), isInt: v.k === 'num' && v.isInt};
                    case '!':
                        return {k: 'bool', v: !this._truthy(v, e.arg)};
                    default:
                        return {k: 'num', v: ~this._wholeNumber(this._toNumber(v, e.arg), '~'), isInt: true};
                }
            }
            case 'binary':
                if (e.op === '++') {
                    let a = this._eval(e.left);
                    let b = this._eval(e.right);
                    if (a.k === 'qubits' && b.k === 'qubits') {
                        return {k: 'qubits', wires: [...a.wires, ...b.wires], scalar: false};
                    }
                    if (a.k === 'bits' && b.k === 'bits') {
                        return {k: 'bits', bits: [...a.bits, ...b.bits], scalar: false};
                    }
                    return this._fail(`Can't join '${this._sourceText(e.left)}' and '${this._sourceText(e.right)}'.`);
                }
                return this._binaryValue(e.op, this._eval(e.left), this._eval(e.right));
            case 'call': {
                if (this._subs.has(e.name)) {
                    return this._fail("QubitBoard can't use the value a subroutine returns.");
                }
                let f = MATH_FUNCTIONS.get(e.name);
                if (f === undefined) {
                    return this._fail(`Unknown function '${e.name}'.`);
                }
                let args = e.args.map(a => this._number(a));
                if (args.length !== f.length) {
                    this._fail(`'${e.name}' takes ${f.length} argument(s) but got ${args.length}.`);
                }
                let v = f(...args);
                return {k: 'num', v, isInt: Number.isInteger(v) && ['floor', 'ceiling'].indexOf(e.name) !== -1};
            }
            case 'cast': {
                let v = this._eval(e.arg);
                switch (e.type) {
                    case 'int':
                    case 'uint':
                        return {k: 'num', v: Math.trunc(this._toNumber(v, e.arg)), isInt: true};
                    case 'bool':
                        return {k: 'bool', v: this._truthy(v, e.arg)};
                    case 'bit':
                        return v.k === 'bits' ? v : {k: 'bits', bits: [this._truthy(v, e.arg) ? 1 : 0], scalar: true};
                    default:
                        return {k: 'num', v: this._toNumber(v, e.arg), isInt: false};
                }
            }
            case 'index': {
                let base = this._eval(e.target);
                let name = this._sourceText(e.target);
                if (base.k === 'qubits') {
                    let indices = this._indices(e.index, base.wires.length, name, 'qubits');
                    let isSingle = e.index[0].k !== 'range' && e.index[0].k !== 'set';
                    return {k: 'qubits', wires: indices.map(i => base.wires[i]), scalar: isSingle};
                }
                if (base.k === 'bits') {
                    let indices = this._indices(e.index, base.bits.length, name, 'bits');
                    let isSingle = e.index[0].k !== 'range' && e.index[0].k !== 'set';
                    return {k: 'bits', bits: indices.map(i => base.bits[i]), scalar: isSingle};
                }
                return this._fail(`'${name}' can't be indexed.`);
            }
            case 'set':
                return {k: 'list', items: e.items.map(item => this._number(item))};
            case 'range':
                return {k: 'list', items: this._range(e, undefined)};
            case 'measure':
                return this._fail("'measure' can only be assigned to bits.");
        }
    }

    private _binaryValue(op: string, a: Value, b: Value): Value {
        if (op === '&&' || op === '||') {
            let x = this._truthy(a);
            let y = this._truthy(b);
            return {k: 'bool', v: op === '&&' ? x && y : x || y};
        }
        let isInt = (a.k === 'num' && a.isInt || a.k === 'bits') && (b.k === 'num' && b.isInt || b.k === 'bits');
        let x = this._toNumber(a);
        let y = this._toNumber(b);
        if (['&', '|', '^', '<<', '>>'].indexOf(op) !== -1) {
            this._wholeNumber(x, op);
            this._wholeNumber(y, op);
        }
        switch (op) {
            case '+': return {k: 'num', v: x + y, isInt};
            case '-': return {k: 'num', v: x - y, isInt};
            case '*': return {k: 'num', v: x * y, isInt};
            case '/': return {k: 'num', v: x / y, isInt: false};
            case '%': return {k: 'num', v: x % y, isInt};
            case '**': return {k: 'num', v: Math.pow(x, y), isInt: isInt && y >= 0};
            case '==': return {k: 'bool', v: x === y};
            case '!=': return {k: 'bool', v: x !== y};
            case '<': return {k: 'bool', v: x < y};
            case '<=': return {k: 'bool', v: x <= y};
            case '>': return {k: 'bool', v: x > y};
            case '>=': return {k: 'bool', v: x >= y};
            case '&': return {k: 'num', v: x & y, isInt: true};
            case '|': return {k: 'num', v: x | y, isInt: true};
            case '^': return {k: 'num', v: x ^ y, isInt: true};
            case '<<': return {k: 'num', v: x << y, isInt: true};
            case '>>': return {k: 'num', v: x >> y, isInt: true};
        }
        return this._fail(`Unknown operator '${op}'.`);
    }

    private _wholeNumber(v: number, op: string): number {
        if (!Number.isInteger(v)) {
            this._fail(op === '^' ? "'^' is exclusive or in OpenQASM 3, and needs whole numbers. Write powers with '**'." :
                `'${op}' needs whole numbers.`);
        }
        return v;
    }

    /** @returns Whether bits hold a measurement result. */
    private _hasMeasured(v: Value): boolean {
        if (v.k !== 'bits') {
            return false;
        }
        for (let b of v.bits) {
            if (typeof b !== 'number' && (this._wireVersions.get(b.wire) || 0) !== b.version) {
                this._fail(`${wireName(b.wire)} changed after it was measured into '${b.name}', ` +
                    "and QubitBoard can only control on the qubit's current value.");
            }
        }
        return v.bits.some(b => typeof b !== 'number');
    }

    private _negate(c: Condition): Condition {
        try {
            return _negateCondition(c);
        } catch (ex) {
            throw ex instanceof CodeError ? new CodeError(ex.message, this._line) : ex;
        }
    }

    private _condition(e: Expr): Condition {
        let unsupported = (): never => this._fail(
            "QubitBoard can only use a measurement in a condition that compares it with 0 or 1.");
        if (e.k === 'binary' && (e.op === '&&' || e.op === '||')) {
            let a = this._condition(e.left);
            let b = this._condition(e.right);
            if (e.op === '||') {
                if (a === true || b === true) {
                    return true;
                }
                if (a === false) {
                    return b;
                }
                return b === false ? a : unsupported();
            }
            if (a === false || b === false) {
                return false;
            }
            if (a === true) {
                return b;
            }
            if (b === true) {
                return a;
            }
            let merged = new Map(a);
            for (let [wire, kind] of b.entries()) {
                if (merged.has(wire) && merged.get(wire) !== kind) {
                    return false;
                }
                merged.set(wire, kind);
            }
            return merged;
        }
        if (e.k === 'unary' && e.op === '!') {
            return this._negate(this._condition(e.arg));
        }
        if (e.k === 'binary' && (e.op === '==' || e.op === '!=')) {
            let a = this._eval(e.left);
            let b = this._eval(e.right);
            if (!this._hasMeasured(a) && !this._hasMeasured(b)) {
                return this._truthy(this._binaryValue(e.op, a, b));
            }
            let [bits, other] = this._hasMeasured(a) ? [a, b] : [b, a];
            if (bits.k !== 'bits' || this._hasMeasured(other)) {
                return unsupported();
            }
            let n = this._toNumber(other);
            let equal = _bitsEqual(bits.bits, n);
            return e.op === '==' ? equal : this._negate(equal);
        }
        let v = this._eval(e);
        if (this._hasMeasured(v) && v.k === 'bits') {
            return v.bits.length === 1 ? _bitsEqual(v.bits, 1) : this._negate(_bitsEqual(v.bits, 0));
        }
        return this._truthy(v, e);
    }
}

/** @returns The condition that bits hold the integer n (bit 0 is the low bit). */
function _bitsEqual(bits: Bit[], n: number): Condition {
    if (!Number.isInteger(n) || n < 0 || n >= Math.pow(2, bits.length)) {
        return false;
    }
    let controls = new Map<number, string>();
    for (let i = 0; i < bits.length; i++) {
        let want = Math.floor(n / Math.pow(2, i)) % 2;
        let b = bits[i];
        if (typeof b === 'number') {
            if (b !== want) {
                return false;
            }
        } else {
            if (controls.has(b.wire) && controls.get(b.wire) !== (want === 1 ? CONTROL : ANTI_CONTROL)) {
                return false;
            }
            controls.set(b.wire, want === 1 ? CONTROL : ANTI_CONTROL);
        }
    }
    return controls.size === 0 ? true : controls;
}

function _negateCondition(c: Condition): Condition {
    if (typeof c === 'boolean') {
        return !c;
    }
    if (c.size !== 1) {
        throw new CodeError("QubitBoard can't negate a condition on more than one measured bit. " +
            "Compare with a number instead, like 'c == 2'.");
    }
    let [[wire, kind]] = [...c.entries()];
    return new Map([[wire, kind === CONTROL ? ANTI_CONTROL : CONTROL]]);
}

/**
 * Shows matrix gates and standard gates defined in the program as QubitBoard's own gates where possible, and expands
 * boxes that can't be shown as boxes (their qubits aren't neighbors in order).
 * @param allowPhase Whether operations may change by a global phase (it's returned).
 */
function finalizeOps(ops: Op[], allowPhase: boolean): {ops: Op[], phase: number} {
    let result: Op[] = [];
    let phase = 0;
    let addPhase = (op: GateOp, angle: number) => {
        if (Math.abs(angle) < 1e-12) {
            return;
        }
        if (op.controls.size === 0) {
            phase += angle;
        } else {
            result.push(controlledPhaseOp(numberArg(angle, true, true), op.controls, op.line));
        }
    };

    for (let op of ops) {
        if (op.kind !== 'gate') {
            result.push(op);
            continue;
        }
        let exact = op.controls.size > 0 || !allowPhase;
        let g = op.gate;
        if (g.t === 'matrix') {
            let found = _recognizeWithPhase(g.matrix, exact);
            if (found === 'identity') {
                continue;
            }
            if (found !== undefined) {
                result.push({...op, gate: found.gate});
                phase += found.phase;
                continue;
            }
            result.push(op);
            continue;
        }
        if (g.t === 'box') {
            let box = g.box;
            if (box.standard && box.qubits <= 4) {
                let u = phased(opsUnitary(box.ops, box.qubits), box.phase);
                let found = recognizeControlled(u, box.qubits, exact);
                if (found === 'identity') {
                    if (!exact) {
                        phase += _phaseOf(u);
                    }
                    continue;
                }
                if (found !== undefined) {
                    let controls = new Map(op.controls);
                    for (let [w, kind] of found.controls.entries()) {
                        controls.set(op.targets[w], kind);
                    }
                    result.push({...op, controls, targets: [op.targets[found.target]], gate: found.gate});
                    if (!exact) {
                        let local: GateOp = {kind: 'gate', controls: found.controls, targets: [found.target],
                            gate: found.gate, line: op.line};
                        phase += _relativePhase(u, opsUnitary([local], box.qubits));
                    }
                    continue;
                }
                if (box.qubits === 1) {
                    let matrixOp: GateOp = {...op, gate: {t: 'matrix', matrix: u, name: box.name}};
                    let sub = finalizeOps([matrixOp], allowPhase);
                    result.push(...sub.ops);
                    phase += sub.phase;
                    continue;
                }
            }
            if (_canBeBox(op, box)) {
                result.push(op);
                addPhase(op, box.phase);
                continue;
            }
            result.push(..._expandBox(op, box));
            addPhase(op, box.phase);
            continue;
        }
        result.push(op);
    }
    return {ops: result, phase};
}

/**
 * A box's height is set by the lowest wire its definition uses, so a definition that leaves its last qubit alone
 * can't be shown as a box of the right size.
 */
function _usesLastWire(box: Box): boolean {
    return box.ops.some(op => op.targets.indexOf(box.qubits - 1) !== -1 || op.controls.has(box.qubits - 1));
}

function _canBeBox(op: GateOp, box: Box): boolean {
    return op.targets.every((w, i) => w === op.targets[0] + i) && _usesLastWire(box);
}

/**
 * @returns A box's definition on the wires it was used on. Phases aren't added: they were already counted when the
 * definition was read, in the box's phase or as phase gates.
 */
function _expandBox(op: GateOp, box: Box): GateOp[] {
    let result: GateOp[] = [];
    for (let inner of box.ops) {
        let mapped: GateOp = {
            ...inner,
            targets: inner.targets.map(w => op.targets[w]),
            controls: new Map([
                ...[...inner.controls.entries()].map(([w, kind]) => [op.targets[w], kind] as [number, string]),
                ...op.controls.entries()]),
            line: op.line
        };
        if (mapped.gate.t === 'box' && !_canBeBox(mapped, mapped.gate.box)) {
            result.push(..._expandBox(mapped, mapped.gate.box));
        } else {
            result.push(mapped);
        }
    }
    return result;
}

function _recognizeWithPhase(m: Matrix, exact: boolean): {gate: NativeG, phase: number} | 'identity' | undefined {
    if (matricesMatch(m, Matrix.identity(2), exact)) {
        return 'identity';
    }
    let gate = recognizeSingleQubit(m, exact);
    if (gate === undefined) {
        return undefined;
    }
    return {gate, phase: exact ? 0 : _relativePhase(m, nativeMatrix(gate))};
}

/** @returns The angle a such that a = e^(ia) b. */
function _relativePhase(a: Matrix, b: Matrix): number {
    let n = a.width();
    let best = [0, 0];
    for (let r = 0; r < n; r++) {
        for (let c = 0; c < n; c++) {
            if (b.cell(c, r).abs() > b.cell(best[1], best[0]).abs()) {
                best = [r, c];
            }
        }
    }
    return a.cell(best[1], best[0]).dividedBy(b.cell(best[1], best[0])).phase();
}

function _phaseOf(u: Matrix): number {
    return u.cell(0, 0).phase();
}

/**
 * Reads an OpenQASM 2 or 3 program.
 */
function interpretQasm(source: string): InterpretResult {
    try {
        let {tokens, writtenByQubitBoard} = lexQasm(source);
        let stmts = parseQasm(tokens, source);
        let interpreter = new QasmInterpreter(source, tokens, writtenByQubitBoard);
        let ops = interpreter.run(stmts);
        return {ops, declaredQubits: interpreter.declaredQubits, writtenByQubitBoard};
    } catch (ex) {
        if (ex instanceof RangeError) {
            throw new CodeError('The code is nested too deeply for QubitBoard to read.');
        }
        throw ex;
    }
}

export {interpretQasm}
export type {InterpretResult}

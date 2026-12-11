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
 * Lays out the operations of an OpenQASM program as columns of circuit JSON.
 *
 * Gates are packed into the earliest column they fit in, as other circuit drawers do. A column's controls apply to
 * every gate in it, so gates only share a column when their controls match. Code QubitBoard wrote itself keeps one
 * line per column instead, so that running it unedited never moves gates.
 */

import {CircuitDefinition} from "../../../circuit/CircuitDefinition.js"
import {CodeError} from "../../CodeError.js"
import {CircuitJsonBuilder, canonicalCircuitJsonText, findGateByName} from "../../CircuitCode.js"
import type {GateJsonObject} from "../../CircuitCode.js"
import {Serializer} from "../../../circuit/Serializer.js"
import {parseDslLine} from "../QubitBoardDsl.js"
import {sameControls} from "./QasmGates.js"
import type {Box, G, GateOp, Op} from "./QasmGates.js"
import {interpretQasm} from "./QasmInterpreter.js"

type CellJson = string | {id: string, arg: string};

interface Cell {
    wire: number;
    json: CellJson;
    height: number;
    line: number;
}

interface Column {
    controls: Map<number, string>;
    cells: Cell[];
    /** Wires with a gate or control. */
    used: Set<number>;
    hasSwap: boolean;
}

/**
 * Gives matrix gates and boxes ids, and registers their definitions with the builder.
 */
class CustomGates {
    private _builder: CircuitJsonBuilder;
    private _matrixIds = new Map<string, string>();
    private _boxIds = new Map<Box, string>();
    private _usedIds = new Set<string>();

    constructor(builder: CircuitJsonBuilder) {
        this._builder = builder;
    }

    private _newId(name: string): string {
        let base = '~' + (name.replace(/†/g, '_dg').replace(/\(.*$/, '').replace(/\W+/g, '_').
            replace(/^_+|_+$/g, '').substring(0, 24) || 'gate');
        let id = base;
        for (let i = 2; this._usedIds.has(id) || this._builder.customGateSet.findGateWithSerializedId(id) !== undefined;
                i++) {
            id = `${base}_${i}`;
        }
        this._usedIds.add(id);
        return id;
    }

    idOf(g: G, line: number): string {
        if (g.t === 'matrix') {
            let matrix = Serializer.toJson(g.matrix) as string;
            let key = `${g.name}|${matrix}`;
            let id = this._matrixIds.get(key);
            if (id === undefined) {
                id = this._newId(g.name);
                this._builder.addCustomGate({id, name: g.name, matrix}, line);
                this._matrixIds.set(key, id);
            }
            return id;
        }
        if (g.t === 'box') {
            let id = this._boxIds.get(g.box);
            if (id === undefined) {
                let cols = packColumns(g.box.ops, g.box.qubits, this).map(columnJson);
                id = this._newId(g.box.name);
                let json: GateJsonObject = {id, name: g.box.name, circuit: {cols}};
                this._builder.addCustomGate(json, line);
                this._boxIds.set(g.box, id);
            }
            return id;
        }
        throw new Error('Not a custom gate.');
    }
}

function columnJson(col: Column): Array<CellJson | 1> {
    let size = col.cells.reduce((m, c) => Math.max(m, c.wire + 1), 0);
    let result = new Array<CellJson | 1>(size).fill(1);
    for (let cell of col.cells) {
        result[cell.wire] = cell.json;
    }
    return result;
}

/** @returns The cells an operation fills, besides its controls. */
function _targetCells(op: GateOp | Extract<Op, {kind: 'measure'}>, customGates: CustomGates): Cell[] {
    if (op.kind === 'measure') {
        return [{wire: op.wire, json: 'Measure', height: 1, line: op.line}];
    }
    let g = op.gate;
    if (g.t === 'native') {
        let json: CellJson = g.arg === undefined ? g.id : {id: g.id, arg: g.arg.text};
        return op.targets.map(wire => ({wire, json, height: 1, line: op.line}));
    }
    let id = customGates.idOf(g, op.line);
    return [{wire: op.targets[0], json: id, height: op.targets.length, line: op.line}];
}

/**
 * Packs operations into columns: each goes into the earliest column it fits in after the gates it follows.
 */
function packColumns(ops: Op[], wireCount: number, customGates: CustomGates): Column[] {
    let columns: Column[] = [];
    let lastAny = new Map<number, number>();
    let lastTarget = new Map<number, number>();
    let get = (m: Map<number, number>, w: number) => m.has(w) ? m.get(w)! : -1;

    for (let op of ops) {
        if (op.kind === 'qb') {
            throw new CodeError('A "@qb" comment only works in code QubitBoard wrote.', op.line);
        }
        if (op.kind === 'barrier') {
            let wires = op.wires !== undefined ? op.wires : Array.from({length: wireCount}, (_, i) => i);
            let m = Math.max(-1, ...wires.map(w => get(lastAny, w)));
            for (let w of wires) {
                lastAny.set(w, m);
                lastTarget.set(w, m);
            }
            continue;
        }
        let controls = op.kind === 'gate' ? op.controls : new Map<number, string>();
        let cells = _targetCells(op, customGates);
        let targetWires: number[] = [];
        for (let cell of cells) {
            for (let k = 0; k < cell.height; k++) {
                targetWires.push(cell.wire + k);
            }
        }
        let isSwap = cells.length > 0 && cells[0].json === 'Swap';
        let start = Math.max(0,
            ...targetWires.map(w => get(lastAny, w) + 1),
            ...[...controls.keys()].map(w => get(lastTarget, w) + 1));

        let fits = (col: Column) => col.cells.length === 0 || sameControls(col.controls, controls) &&
            targetWires.every(w => !col.used.has(w)) && !(isSwap && col.hasSwap);
        let c = start;
        while (c < columns.length && !fits(columns[c])) {
            c++;
        }
        while (columns.length <= c) {
            columns.push({controls: new Map(), cells: [], used: new Set(), hasSwap: false});
        }
        let col = columns[c];
        if (col.cells.length === 0) {
            col.controls = new Map(controls);
            for (let [wire, kind] of controls.entries()) {
                col.cells.push({wire, json: kind, height: 1, line: op.line});
                col.used.add(wire);
            }
        }
        col.cells.push(...cells);
        targetWires.forEach(w => col.used.add(w));
        col.hasSwap = col.hasSwap || isSwap;
        for (let w of targetWires) {
            lastAny.set(w, c);
            lastTarget.set(w, c);
        }
        for (let w of controls.keys()) {
            lastAny.set(w, Math.max(get(lastAny, w), c));
        }
    }
    return columns;
}

function _addCell(builder: CircuitJsonBuilder, cell: Cell): void {
    let id = typeof cell.json === 'string' ? cell.json : cell.json.id;
    let gate = findGateByName(id, builder.customGateSet);
    if (gate === undefined) {
        throw new Error(`Missing gate: ${id}`);
    }
    builder.addGate(cell.wire, gate, typeof cell.json === 'string' ? undefined : cell.json.arg, cell.line);
}

/**
 * The original reading of code QubitBoard wrote: statements on one line share a column when their controls match.
 */
function _layoutByLine(ops: Op[], builder: CircuitJsonBuilder, customGates: CustomGates): void {
    let columnControls: Map<number, string> | undefined = undefined;
    let lastLine = -1;
    for (let op of ops) {
        if (op.kind === 'qb') {
            parseDslLine(op.text, op.line, builder);
            columnControls = undefined;
            continue;
        }
        if (op.kind === 'barrier') {
            continue;
        }
        let controls = op.kind === 'gate' ? op.controls : new Map<number, string>();
        let cells = _targetCells(op, customGates);
        let fits = op.line === lastLine && columnControls !== undefined && sameControls(columnControls, controls) &&
            cells.every(e => !builder.currentColumnTouches(e.wire, e.height));
        if (!fits) {
            builder.startColumn();
            columnControls = controls;
            for (let [wire, kind] of controls.entries()) {
                _addCell(builder, {wire, json: kind, height: 1, line: op.line});
            }
        }
        cells.forEach(cell => _addCell(builder, cell));
        lastLine = op.line;
    }
}

/**
 * Reports gates QubitBoard would show as disabled, such as a Hadamard on a measured qubit.
 */
function _checkNothingDisabled(builder: CircuitJsonBuilder, columns: Column[]): void {
    let circuit: CircuitDefinition = Serializer.fromJson(CircuitDefinition, builder.toJson());
    columns.forEach((col, c) => {
        for (let cell of col.cells) {
            let reason = circuit.gateAtLocIsDisabledReason(c, cell.wire);
            if (reason !== undefined) {
                let message = reason.indexOf('remix') !== -1 ?
                    `QubitBoard can't use q[${cell.wire}] here: a measured qubit can't be put back into superposition.` :
                    `QubitBoard can't apply this gate to q[${cell.wire}]: ${reason.replace(/\s+/g, ' ')}.`;
                throw new CodeError(message, cell.line);
            }
        }
    });
}

/**
 * Reads an OpenQASM 2 or 3 program as canonical circuit JSON text.
 */
function readOpenQasm(text: string): string {
    let {ops, declaredQubits, writtenByQubitBoard} = interpretQasm(text);
    let builder = new CircuitJsonBuilder();
    if (declaredQubits !== undefined) {
        builder.setQubitCount(declaredQubits, 1);
    }
    let customGates = new CustomGates(builder);
    if (writtenByQubitBoard) {
        _layoutByLine(ops, builder, customGates);
    } else {
        let wireCount = declaredQubits !== undefined ? declaredQubits : 1 + Math.max(-1, ...ops.map(op =>
            op.kind === 'gate' ? Math.max(...op.targets, ...op.controls.keys()) :
            op.kind === 'measure' ? op.wire : -1));
        let columns = packColumns(ops, wireCount, customGates);
        for (let col of columns) {
            builder.startColumn();
            col.cells.forEach(cell => _addCell(builder, cell));
        }
        _checkNothingDisabled(builder, columns);
    }
    return canonicalCircuitJsonText(builder.toJson());
}

export {readOpenQasm}

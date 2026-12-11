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
 * OpenQASM 3 view of the circuit.
 *
 * Only exact translations are written: a gate is written as QASM only when the QASM gate has the same matrix,
 * including global phase (which matters once the gate is controlled). Everything else (displays, arithmetic,
 * postselection, time-varying formulas, ...) is written as a "// @qb ..." comment holding the column in QubitBoard's own
 * language. Standard QASM tools ignore those comments, while the reader reads them back, so nothing is lost on a round
 * trip. Each line is one column of the circuit.
 *
 * Reading accepts OpenQASM 2 and 3 as other tools write it; see the qasm/ folder.
 */

import {CircuitModel, evalConstantFormula} from "../CircuitCode.js"
import type {ColumnEntry} from "../CircuitCode.js"
import type {CodeLanguage} from "../Languages.js"
import {formatColumn, formatCustomGate, formatInit} from "./QubitBoardDsl.js"
import {readOpenQasm} from "./qasm/QasmLayout.js"

const PRAGMA = '@qb';
const CONTROL_ID = '•';
const ANTI_CONTROL_ID = '◦';

/** Fixed single-qubit gates with an exact standard-library equivalent. */
const ID_TO_QASM = new Map<string, string>([
    ['H', 'h'],
    ['X', 'x'],
    ['Y', 'y'],
    ['Z', 'z'],
    ['Z^½', 's'],
    ['Z^-½', 'sdg'],
    ['Z^¼', 't'],
    ['Z^-¼', 'tdg'],
    ['X^½', 'sx'],
    ['X^-½', 'inv @ sx']
]);

/** Formula gates that are exactly rx/ry/rz when their formula is a constant. */
const ROTATION_ID_TO_QASM = new Map<string, string>([
    ['Rxft', 'rx'],
    ['Ryft', 'ry'],
    ['Rzft', 'rz']
]);

/** Controlled forms with a standard-library name, keyed by "<number of controls>:<base gate>". */
const CONTROLLED_NAMES = new Map<string, string>([
    ['1:x', 'cx'],
    ['1:y', 'cy'],
    ['1:z', 'cz'],
    ['1:h', 'ch'],
    ['1:swap', 'cswap'],
    ['1:rx', 'crx'],
    ['1:ry', 'cry'],
    ['1:rz', 'crz'],
    ['1:p', 'cp'],
    ['2:x', 'ccx']
]);

const QASM_FUNCTIONS = ['sin', 'cos', 'tan', 'exp', 'ln', 'sqrt'];

/**
 * @param formula A formula gate's formula.
 * @returns The same value as a QASM expression, or undefined if there's no exact equivalent
 * (e.g. it depends on time, or uses syntax QASM lacks such as implicit multiplication).
 */
function formulaToQasm(formula: unknown): string | undefined {
    if (typeof formula !== 'string' || evalConstantFormula(formula) === undefined) {
        return undefined;
    }
    let rest = formula;
    let prevEndsOperand = false;
    let prevIsFunction = false;
    while (rest.trim() !== '') {
        let m = rest.match(/^\s*(?:(\d+\.?\d*(?:e[+-]?\d+)?|\.\d+(?:e[+-]?\d+)?)|([A-Za-z_]\w*)|([-+*\/^()]))/);
        if (m === null) {
            return undefined;
        }
        rest = rest.substring(m[0].length);
        let [, num, ident, op] = m;
        let startsOperand = num !== undefined || ident !== undefined || op === '(';
        if (startsOperand && prevEndsOperand && !(prevIsFunction && op === '(')) {
            return undefined; // Implicit multiplication like "2 pi".
        }
        if (ident !== undefined && ident !== 'pi' && QASM_FUNCTIONS.indexOf(ident) === -1) {
            return undefined;
        }
        prevIsFunction = ident !== undefined && ident !== 'pi';
        prevEndsOperand = num !== undefined || ident !== undefined || op === ')';
    }
    return formula.split('^').join('**').trim();
}

/**
 * @param controls Sorted by wire.
 * @returns Modifier prefix like "ctrl(2) @ negctrl @ ".
 */
function _modifierPrefix(controls: ColumnEntry[]): string {
    let result = '';
    let i = 0;
    while (i < controls.length) {
        let j = i;
        while (j < controls.length && controls[j].id === controls[i].id) {
            j++;
        }
        let name = controls[i].id === CONTROL_ID ? 'ctrl' : 'negctrl';
        result += (j - i > 1 ? `${name}(${j - i})` : name) + ' @ ';
        i = j;
    }
    return result;
}

/**
 * @param entries A column's gates.
 * @returns The column as QASM statements, or undefined if it has no exact QASM form.
 */
function _columnToQasm(entries: ColumnEntry[]): string | undefined {
    let controls = entries.filter(e => e.id === CONTROL_ID || e.id === ANTI_CONTROL_ID);
    let others = entries.filter(e => e.id !== CONTROL_ID && e.id !== ANTI_CONTROL_ID);
    if (others.length === 0 || entries.some(e => e.raw !== undefined)) {
        return undefined;
    }

    let swaps = others.filter(e => e.id === 'Swap');
    let measures = others.filter(e => e.id === 'Measure');
    if ((swaps.length > 0 && swaps.length !== 2) || (measures.length > 0 && controls.length > 0)) {
        return undefined;
    }

    let onlyPlainControls = controls.every(e => e.id === CONTROL_ID);
    let ctrlOperands = controls.map(e => `q[${e.wire}]`);
    let statement = (base: string, params: string, targets: number[]): string => {
        let shortName = onlyPlainControls ? CONTROLLED_NAMES.get(`${controls.length}:${base}`) : undefined;
        let head = controls.length === 0 ? base :
            shortName !== undefined ? shortName :
            _modifierPrefix(controls) + base;
        let operands = [...ctrlOperands, ...targets.map(w => `q[${w}]`)].join(', ');
        return `${head}${params} ${operands};`;
    };

    let statements: string[] = [];
    for (let e of others) {
        let fixed = e.arg === undefined ? ID_TO_QASM.get(e.id) : undefined;
        let rotation = ROTATION_ID_TO_QASM.get(e.id);
        let angle = formulaToQasm(e.arg);
        if (e.id === 'Measure') {
            statements.push(`measure q[${e.wire}];`);
        } else if (e.id === 'Swap') {
            if (e === swaps[0]) {
                statements.push(statement('swap', '', [swaps[0].wire, swaps[1].wire]));
            }
        } else if (fixed !== undefined) {
            statements.push(statement(fixed, '', [e.wire]));
        } else if (rotation !== undefined && angle !== undefined) {
            statements.push(statement(rotation, `(${angle})`, [e.wire]));
        } else if (e.id === 'Z^ft' && angle !== undefined) {
            statements.push(statement('p', `(pi*(${angle}))`, [e.wire]));
        } else {
            return undefined;
        }
    }
    return statements.join(' ');
}

const OpenQasm3: CodeLanguage = {
    id: 'openqasm3',
    label: 'OpenQASM 3',
    commentPrefix: '//',

    emit(jsonText: string): string {
        let model = new CircuitModel(jsonText);
        let lines = [
            'OPENQASM 3.0;',
            'include "stdgates.inc";',
            '// One line per column. "// @qb" lines hold QubitBoard-only gates; other QASM tools ignore them.',
            `qubit[${model.numWires}] q;`
        ];
        for (let {wire, state} of model.init) {
            lines.push(`// ${PRAGMA} ${formatInit(wire, state, true)}`);
        }
        for (let g of model.customGates) {
            lines.push(`// ${PRAGMA} ${formatCustomGate(g)}`);
        }
        lines.push('');
        for (let col of model.columns) {
            let qasm = _columnToQasm(col);
            lines.push(qasm !== undefined ? qasm : `// ${PRAGMA} ${formatColumn(col, true)}`);
        }
        return lines.join('\n') + '\n';
    },

    parse(text: string): string {
        return readOpenQasm(text);
    },

    highlightRules: [
        ['//\\s*@qb.*', 'pragma'],
        ['//.*', 'cm'],
        ['"[^"]*"', 'str'],
        ['\\b(?:OPENQASM|include|qubit|qreg|bit|creg|measure|barrier)\\b', 'kw'],
        ['\\b(?:ctrl|negctrl|inv|pow)\\b', 'ctl'],
        ['\\b[A-Za-z_]\\w*\\s*\\[\\s*\\d+\\s*\\]', 'wire'],
        ['\\bpi\\b|π|\\b\\d+(?:\\.\\d+)?\\b', 'num']
    ]
};

export {OpenQasm3, formulaToQasm}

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
 * Parses OpenQASM 2 and 3 tokens into statements.
 *
 * The parser accepts the whole language, including parts QubitBoard can't show, so that the interpreter can explain
 * why a statement can't be shown instead of reporting a syntax error. Calibration blocks (defcal, cal) are skipped.
 */

import {CodeError} from "../../CodeError.js"
import type {Token} from "./QasmLexer.js"

type Expr =
    {k: 'num', text: string, value: number, isInt: boolean, span: Span} |
    {k: 'dur', span: Span} |
    {k: 'str', value: string, span: Span} |
    {k: 'id', name: string, span: Span} |
    {k: 'hwq', index: number, span: Span} |
    {k: 'unary', op: string, arg: Expr, span: Span} |
    {k: 'binary', op: string, left: Expr, right: Expr, span: Span} |
    {k: 'call', name: string, args: Expr[], span: Span} |
    {k: 'cast', type: string, arg: Expr, span: Span} |
    {k: 'index', target: Expr, index: Expr[], span: Span} |
    {k: 'set', items: Expr[], span: Span} |
    {k: 'range', start: Expr, step: Expr | undefined, stop: Expr, span: Span} |
    {k: 'measure', arg: Expr, span: Span};

/** The tokens an expression came from, as indices into the token list. */
interface Span {
    first: number;
    last: number;
}

interface Modifier {
    kind: 'ctrl' | 'negctrl' | 'inv' | 'pow';
    arg: Expr | undefined;
}

interface ClassicalType {
    name: string;
    /** The type as written, e.g. "float[64]". */
    text: string;
}

type Stmt = {line: number} & (
    {k: 'version', version: number} |
    {k: 'include', file: string} |
    {k: 'qubitDecl', name: string, size: Expr | undefined} |
    {k: 'classicalDecl', type: ClassicalType, name: string, size: Expr | undefined, init: Expr | undefined,
        isConst: boolean, io: 'input' | 'output' | undefined} |
    {k: 'let', name: string, value: Expr} |
    {k: 'gateDef', name: string, params: string[], qubits: string[], body: Stmt[]} |
    {k: 'opaque', name: string} |
    {k: 'extern', name: string} |
    {k: 'def', name: string, args: Array<{name: string, isQubit: boolean}>, body: Stmt[]} |
    {k: 'gateCall', modifiers: Modifier[], name: string, params: Expr[] | undefined, operands: Expr[]} |
    {k: 'measure', source: Expr, target: Expr | undefined} |
    {k: 'reset', operands: Expr[]} |
    {k: 'barrier', operands: Expr[]} |
    {k: 'box', body: Stmt[]} |
    {k: 'assign', target: Expr, op: string, value: Expr} |
    {k: 'if', cond: Expr, then: Stmt[], else: Stmt[] | undefined} |
    {k: 'for', varName: string, values: Expr, body: Stmt[]} |
    {k: 'while', cond: Expr, body: Stmt[]} |
    {k: 'switch', value: Expr, cases: Array<{values: Expr[], body: Stmt[]}>, default: Stmt[] | undefined} |
    {k: 'break'} |
    {k: 'continue'} |
    {k: 'end'} |
    {k: 'return', value: Expr | undefined} |
    {k: 'qb', text: string} |
    {k: 'ignore'} |
    {k: 'unsupported', what: string}
);

const CLASSICAL_TYPES = ['bit', 'creg', 'int', 'uint', 'float', 'angle', 'bool', 'complex', 'duration', 'stretch'];
const ASSIGN_OPS = ['=', '+=', '-=', '*=', '/=', '%=', '**=', '^=', '&=', '|=', '<<=', '>>='];

/** Binary operators by precedence, loosest first. */
const BINARY_LEVELS: string[][] = [
    ['++'],
    ['||'],
    ['&&'],
    ['|'],
    ['^'],
    ['&'],
    ['==', '!='],
    ['<', '<=', '>', '>='],
    ['<<', '>>'],
    ['+', '-'],
    ['*', '/', '%']
];

class QasmParser {
    private _tokens: Token[];
    private _source: string;
    private _pos = 0;
    /** OpenQASM 2 writes powers as '^'; OpenQASM 3 uses '^' for exclusive or. */
    private _version = 3;

    constructor(tokens: Token[], source: string) {
        this._tokens = tokens;
        this._source = source;
    }

    parseProgram(): Stmt[] {
        let result: Stmt[] = [];
        while (this._peek().kind !== 'eof') {
            result.push(this._statement());
        }
        return result;
    }

    private _peek(offset: number = 0): Token {
        return this._tokens[Math.min(this._pos + offset, this._tokens.length - 1)];
    }

    private _next(): Token {
        let t = this._peek();
        if (t.kind !== 'eof') {
            this._pos++;
        }
        return t;
    }

    private _isOp(text: string, offset: number = 0): boolean {
        let t = this._peek(offset);
        return t.kind === 'op' && t.text === text;
    }

    private _isWord(text: string, offset: number = 0): boolean {
        let t = this._peek(offset);
        return t.kind === 'id' && t.text === text;
    }

    private _fail(message: string, token: Token = this._peek()): never {
        throw new CodeError(message, token.line);
    }

    private _expectOp(text: string): Token {
        if (!this._isOp(text)) {
            let t = this._peek();
            if (text === ';' && this._pos > 0) {
                let prev = this._tokens[this._pos - 1];
                let first = this._pos - 1;
                while (first > 0 && this._tokens[first - 1].line === prev.line && !this._isSeparator(first - 1)) {
                    first--;
                }
                this._fail(`Missing ';' after '${this._text(first, this._pos - 1)}'.`, prev);
            }
            this._fail(t.kind === 'eof' ? `Expected '${text}' but the code ended.` :
                `Expected '${text}' but found '${t.text}'.`);
        }
        return this._next();
    }

    private _isSeparator(index: number): boolean {
        let t = this._tokens[index];
        return t.kind === 'op' && (t.text === ';' || t.text === '{' || t.text === '}');
    }

    private _expectId(what: string = 'a name'): string {
        let t = this._peek();
        if (t.kind !== 'id') {
            this._fail(t.kind === 'eof' ? `Expected ${what} but the code ended.` :
                `Expected ${what} but found '${t.text}'.`);
        }
        return this._next().text;
    }

    /** The source text of tokens first..last, as written. */
    private _text(first: number, last: number): string {
        return this._source.substring(this._tokens[first].start, this._tokens[last].end).replace(/\s+/g, ' ').trim();
    }

    private _skipToSemicolon(): void {
        while (this._peek().kind !== 'eof' && !this._isOp(';')) {
            this._next();
        }
        this._next();
    }

    /** Skips a braced block, including nested braces. */
    private _skipBlock(): void {
        while (this._peek().kind !== 'eof' && !this._isOp('{')) {
            this._next();
        }
        let depth = 0;
        do {
            let t = this._next();
            if (t.kind === 'eof') {
                this._fail("A '{' is missing its '}'.");
            }
            if (t.kind === 'op' && t.text === '{') {
                depth++;
            } else if (t.kind === 'op' && t.text === '}') {
                depth--;
            }
        } while (depth > 0);
    }

    private _block(): Stmt[] {
        if (this._isOp('{')) {
            this._next();
            let result: Stmt[] = [];
            while (!this._isOp('}')) {
                if (this._peek().kind === 'eof') {
                    this._fail("A '{' is missing its '}'.");
                }
                result.push(this._statement());
            }
            this._next();
            return result;
        }
        return [this._statement()];
    }

    private _statement(): Stmt {
        let t = this._peek();
        let line = t.line;

        if (t.kind === 'qb') {
            this._next();
            return {line, k: 'qb', text: t.text};
        }
        if (t.kind === 'op' && t.text === ';') {
            this._next();
            return {line, k: 'ignore'};
        }
        if (t.kind === 'op' && t.text === '{') {
            return {line, k: 'box', body: this._block()};
        }
        if (t.kind === 'hwq') {
            return this._gateCallOrAssignment(line);
        }
        if (t.kind !== 'id') {
            this._fail(`Unexpected '${t.text}'.`);
        }

        switch (t.text) {
            case 'OPENQASM': {
                this._next();
                let v = this._next();
                this._expectOp(';');
                this._version = Math.floor(Number(v.text));
                return {line, k: 'version', version: this._version};
            }
            case 'include': {
                this._next();
                let file = this._next();
                if (file.kind !== 'str') {
                    this._fail('Expected a file name in quotes after include.', file);
                }
                this._expectOp(';');
                return {line, k: 'include', file: file.text};
            }
            case 'qubit':
            case 'qreg':
                return this._qubitDecl(line);
            case 'const':
            case 'input':
            case 'output':
                return this._classicalDecl(line);
            case 'let': {
                this._next();
                let name = this._expectId();
                this._expectOp('=');
                let value = this._expr();
                this._expectOp(';');
                return {line, k: 'let', name, value};
            }
            case 'gate':
                return this._gateDef(line);
            case 'opaque': {
                this._next();
                let name = this._expectId('a gate name');
                this._skipToSemicolon();
                return {line, k: 'opaque', name};
            }
            case 'def':
                return this._def(line);
            case 'extern': {
                this._next();
                let name = this._expectId();
                this._skipToSemicolon();
                return {line, k: 'extern', name};
            }
            case 'defcal':
            case 'cal':
                this._skipBlock();
                return {line, k: 'ignore'};
            case 'defcalgrammar':
                this._skipToSemicolon();
                return {line, k: 'ignore'};
            case 'measure': {
                this._next();
                let source = this._expr();
                let target: Expr | undefined = undefined;
                if (this._isOp('->')) {
                    this._next();
                    target = this._expr();
                }
                this._expectOp(';');
                return {line, k: 'measure', source, target};
            }
            case 'reset': {
                this._next();
                let operands = this._operandList();
                this._expectOp(';');
                return {line, k: 'reset', operands};
            }
            case 'barrier': {
                this._next();
                let operands = this._isOp(';') ? [] : this._operandList();
                this._expectOp(';');
                return {line, k: 'barrier', operands};
            }
            case 'delay':
            case 'nop':
                this._skipToSemicolon();
                return {line, k: 'ignore'};
            case 'box': {
                this._next();
                if (this._isOp('[')) {
                    this._next();
                    this._expr();
                    this._expectOp(']');
                }
                return {line, k: 'box', body: this._block()};
            }
            case 'if': {
                this._next();
                this._expectOp('(');
                let cond = this._expr();
                this._expectOp(')');
                let then = this._block();
                let elseBody: Stmt[] | undefined = undefined;
                if (this._isWord('else')) {
                    this._next();
                    elseBody = this._block();
                }
                return {line, k: 'if', cond, then, else: elseBody};
            }
            case 'for': {
                this._next();
                if (CLASSICAL_TYPES.indexOf(this._peek().text) !== -1) {
                    this._type();
                }
                let varName = this._expectId('a loop variable');
                if (!this._isWord('in')) {
                    this._fail(`Expected 'in' but found '${this._peek().text}'.`);
                }
                this._next();
                let values = this._isOp('[') ? this._bracketRange() : this._expr();
                return {line, k: 'for', varName, values, body: this._block()};
            }
            case 'while': {
                this._next();
                this._expectOp('(');
                let cond = this._expr();
                this._expectOp(')');
                return {line, k: 'while', cond, body: this._block()};
            }
            case 'switch':
                return this._switch(line);
            case 'break':
            case 'continue':
            case 'end':
                this._next();
                this._expectOp(';');
                return {line, k: t.text as 'break' | 'continue' | 'end'};
            case 'return': {
                this._next();
                let value = this._isOp(';') ? undefined : this._isWord('measure') ? this._measureExpr() : this._expr();
                this._expectOp(';');
                return {line, k: 'return', value};
            }
            case 'array':
                this._skipToSemicolon();
                return {line, k: 'unsupported', what: "Arrays aren't supported by QubitBoard."};
        }

        if (CLASSICAL_TYPES.indexOf(t.text) !== -1) {
            return this._classicalDecl(line);
        }
        return this._gateCallOrAssignment(line);
    }

    private _qubitDecl(line: number): Stmt {
        let keyword = this._next().text;
        if (keyword === 'qreg') {
            let name = this._expectId();
            this._expectOp('[');
            let size = this._expr();
            this._expectOp(']');
            this._expectOp(';');
            return {line, k: 'qubitDecl', name, size};
        }
        let size: Expr | undefined = undefined;
        if (this._isOp('[')) {
            this._next();
            size = this._expr();
            this._expectOp(']');
        }
        let name = this._expectId();
        this._expectOp(';');
        return {line, k: 'qubitDecl', name, size};
    }

    private _type(): ClassicalType {
        let first = this._pos;
        let name = this._expectId('a type');
        if (this._isOp('[')) {
            let depth = 0;
            do {
                let t = this._next();
                if (t.kind === 'eof') {
                    this._fail("A '[' is missing its ']'.");
                }
                if (t.kind === 'op' && t.text === '[') {
                    depth++;
                } else if (t.kind === 'op' && t.text === ']') {
                    depth--;
                }
            } while (depth > 0);
        }
        return {name, text: this._text(first, this._pos - 1).replace(/ /g, '')};
    }

    private _classicalDecl(line: number): Stmt {
        let isConst = false;
        let io: 'input' | 'output' | undefined = undefined;
        if (this._isWord('const')) {
            this._next();
            isConst = true;
        } else if (this._isWord('input') || this._isWord('output')) {
            io = this._next().text as 'input' | 'output';
        }

        if (this._isWord('creg')) {
            this._next();
            let name = this._expectId();
            this._expectOp('[');
            let size = this._expr();
            this._expectOp(']');
            this._expectOp(';');
            return {line, k: 'classicalDecl', type: {name: 'bit', text: 'creg'}, name, size, init: undefined, isConst, io};
        }

        let typeStart = this._pos;
        let type = this._type();
        let size: Expr | undefined = undefined;
        if (type.name === 'bit' && type.text !== 'bit') {
            // Re-read the size of a bit register, which can be a constant expression.
            let save = this._pos;
            this._pos = typeStart + 1;
            this._expectOp('[');
            size = this._expr();
            this._pos = save;
        }
        let name = this._expectId();
        let init: Expr | undefined = undefined;
        if (this._isOp('=')) {
            this._next();
            init = this._isWord('measure') ? this._measureExpr() : this._expr();
        }
        this._expectOp(';');
        return {line, k: 'classicalDecl', type, name, size, init, isConst, io};
    }

    private _gateDef(line: number): Stmt {
        this._next();
        let name = this._expectId('a gate name');
        let params: string[] = [];
        if (this._isOp('(')) {
            this._next();
            while (!this._isOp(')')) {
                params.push(this._expectId('a parameter name'));
                if (!this._isOp(')')) {
                    this._expectOp(',');
                }
            }
            this._next();
        }
        let qubits: string[] = [];
        while (!this._isOp('{')) {
            qubits.push(this._expectId('a qubit name'));
            if (!this._isOp('{')) {
                this._expectOp(',');
            }
        }
        if (qubits.length === 0) {
            this._fail(`The gate '${name}' needs at least one qubit.`);
        }
        return {line, k: 'gateDef', name, params, qubits, body: this._block()};
    }

    private _def(line: number): Stmt {
        this._next();
        let name = this._expectId('a subroutine name');
        this._expectOp('(');
        let args: Array<{name: string, isQubit: boolean}> = [];
        while (!this._isOp(')')) {
            if (this._isWord('readonly') || this._isWord('mutable')) {
                this._fail("Arrays aren't supported by QubitBoard.");
            }
            let type = this._isWord('qreg') ? (this._next(), {name: 'qubit', text: 'qubit'}) : this._type();
            let isQubit = type.name === 'qubit';
            let argName = this._expectId('a parameter name');
            if (isQubit && this._isOp('[')) {
                this._next();
                this._expr();
                this._expectOp(']');
            }
            args.push({name: argName, isQubit});
            if (!this._isOp(')')) {
                this._expectOp(',');
            }
        }
        this._next();
        if (this._isOp('->')) {
            this._next();
            this._type();
        }
        return {line, k: 'def', name, args, body: this._block()};
    }

    private _switch(line: number): Stmt {
        this._next();
        this._expectOp('(');
        let value = this._expr();
        this._expectOp(')');
        this._expectOp('{');
        let cases: Array<{values: Expr[], body: Stmt[]}> = [];
        let defaultBody: Stmt[] | undefined = undefined;
        while (!this._isOp('}')) {
            if (this._isWord('case')) {
                this._next();
                let values = [this._expr()];
                while (this._isOp(',')) {
                    this._next();
                    values.push(this._expr());
                }
                cases.push({values, body: this._block()});
            } else if (this._isWord('default')) {
                this._next();
                defaultBody = this._block();
            } else {
                this._fail(`Expected 'case' or 'default' but found '${this._peek().text}'.`);
            }
        }
        this._next();
        return {line, k: 'switch', value, cases, default: defaultBody};
    }

    private _operandList(): Expr[] {
        let result = [this._expr()];
        while (this._isOp(',')) {
            this._next();
            result.push(this._expr());
        }
        return result;
    }

    private _gateCallOrAssignment(line: number): Stmt {
        let modifiers: Modifier[] = [];
        while (['ctrl', 'negctrl', 'inv', 'pow'].indexOf(this._peek().text) !== -1 &&
                (this._isOp('@', 1) || this._isOp('(', 1))) {
            let kind = this._next().text as Modifier['kind'];
            let arg: Expr | undefined = undefined;
            if (this._isOp('(')) {
                this._next();
                arg = this._expr();
                this._expectOp(')');
            }
            this._expectOp('@');
            modifiers.push({kind, arg});
        }

        if (modifiers.length === 0) {
            // An assignment starts with a variable and an assignment operator.
            let save = this._pos;
            if (this._peek().kind === 'id') {
                let target = this._postfix();
                let op = this._peek();
                if (op.kind === 'op' && ASSIGN_OPS.indexOf(op.text) !== -1) {
                    this._next();
                    let value = this._isWord('measure') ? this._measureExpr() : this._expr();
                    this._expectOp(';');
                    return value.k === 'measure' && op.text === '=' ?
                        {line, k: 'measure', source: value.arg, target} :
                        {line, k: 'assign', target, op: op.text, value};
                }
            }
            this._pos = save;
        }

        let nameToken = this._peek();
        let name = nameToken.kind === 'hwq' ? '' : this._expectId('a gate name');
        let params: Expr[] | undefined = undefined;
        if (this._isOp('(')) {
            this._next();
            params = [];
            while (!this._isOp(')')) {
                params.push(this._expr());
                if (!this._isOp(')')) {
                    this._expectOp(',');
                }
            }
            this._next();
        }
        if (this._isOp('[')) {
            // A duration, as in "rx(pi)[100ns] q;".
            this._next();
            this._expr();
            this._expectOp(']');
        }
        let operands = this._isOp(';') ? [] : this._operandList();
        if (name === '') {
            this._fail(`Expected a gate name but found '${nameToken.text}'.`, nameToken);
        }
        this._expectOp(';');
        return {line, k: 'gateCall', modifiers, name, params, operands};
    }

    private _measureExpr(): Expr {
        let first = this._pos;
        this._next();
        let arg = this._expr();
        return {k: 'measure', arg, span: {first, last: this._pos - 1}};
    }

    /** Parses "[a:b]", "[a:c:b]" or an index list, as used after "for ... in". */
    private _bracketRange(): Expr {
        let first = this._pos;
        this._expectOp('[');
        let item = this._indexItem();
        this._expectOp(']');
        if (item.k !== 'range') {
            return {k: 'set', items: [item], span: {first, last: this._pos - 1}};
        }
        return {...item, span: {first, last: this._pos - 1}};
    }

    private _indexItem(): Expr {
        let first = this._pos;
        if (this._isOp('{')) {
            return this._primary();
        }
        let start = this._expr();
        if (!this._isOp(':')) {
            return start;
        }
        this._next();
        let second = this._expr();
        let third: Expr | undefined = undefined;
        if (this._isOp(':')) {
            this._next();
            third = this._expr();
        }
        return third === undefined ?
            {k: 'range', start, step: undefined, stop: second, span: {first, last: this._pos - 1}} :
            {k: 'range', start, step: second, stop: third, span: {first, last: this._pos - 1}};
    }

    private _expr(): Expr {
        return this._binary(0);
    }

    private _binary(level: number): Expr {
        if (level >= BINARY_LEVELS.length) {
            return this._unary();
        }
        let first = this._pos;
        let left = this._binary(level + 1);
        while (true) {
            let t = this._peek();
            if (t.kind !== 'op' || BINARY_LEVELS[level].indexOf(t.text) === -1 || t.text === '^' && this._version < 3) {
                return left;
            }
            this._next();
            let right = this._binary(level + 1);
            left = {k: 'binary', op: t.text, left, right, span: {first, last: this._pos - 1}};
        }
    }

    private _unary(): Expr {
        let first = this._pos;
        let t = this._peek();
        if (t.kind === 'op' && (t.text === '-' || t.text === '!' || t.text === '~' || t.text === '+')) {
            this._next();
            let arg = this._unary();
            return t.text === '+' ? arg : {k: 'unary', op: t.text, arg, span: {first, last: this._pos - 1}};
        }
        return this._power();
    }

    private _power(): Expr {
        let first = this._pos;
        let base = this._postfix();
        let t = this._peek();
        if (t.kind === 'op' && (t.text === '**' || t.text === '^' && this._version < 3)) {
            this._next();
            let exponent = this._unary();
            return {k: 'binary', op: '**', left: base, right: exponent, span: {first, last: this._pos - 1}};
        }
        return base;
    }

    private _postfix(): Expr {
        let first = this._pos;
        let result = this._primary();
        while (this._isOp('[')) {
            this._next();
            let items = [this._indexItem()];
            while (this._isOp(',')) {
                this._next();
                items.push(this._indexItem());
            }
            this._expectOp(']');
            result = {k: 'index', target: result, index: items, span: {first, last: this._pos - 1}};
        }
        return result;
    }

    private _primary(): Expr {
        let first = this._pos;
        let t = this._next();
        let span = (): Span => ({first, last: this._pos - 1});
        switch (t.kind) {
            case 'num': {
                let clean = t.text.replace(/_/g, '');
                let isInt = /^(0[xXbBoO])?[0-9a-fA-F]+$/.test(clean) && !/[.eE]/.test(clean) || /^0[xX]/.test(clean);
                let value = /^0[bB]/.test(clean) ? parseInt(clean.substring(2), 2) :
                    /^0[oO]/.test(clean) ? parseInt(clean.substring(2), 8) :
                    Number(clean);
                return {k: 'num', text: t.text, value, isInt, span: span()};
            }
            case 'dur':
                return {k: 'dur', span: span()};
            case 'str':
                return {k: 'str', value: t.text, span: span()};
            case 'hwq':
                return {k: 'hwq', index: parseInt(t.text.substring(1), 10), span: span()};
            case 'id': {
                if (CLASSICAL_TYPES.indexOf(t.text) !== -1 && (this._isOp('(') || this._isOp('['))) {
                    this._pos--;
                    let type = this._type();
                    this._expectOp('(');
                    let arg = this._expr();
                    this._expectOp(')');
                    return {k: 'cast', type: type.name, arg, span: span()};
                }
                if (this._isOp('(')) {
                    this._next();
                    let args: Expr[] = [];
                    while (!this._isOp(')')) {
                        args.push(this._expr());
                        if (!this._isOp(')')) {
                            this._expectOp(',');
                        }
                    }
                    this._next();
                    return {k: 'call', name: t.text, args, span: span()};
                }
                if (t.text === 'measure') {
                    let arg = this._expr();
                    return {k: 'measure', arg, span: span()};
                }
                return {k: 'id', name: t.text, span: span()};
            }
            case 'op':
                if (t.text === '(') {
                    let inner = this._expr();
                    this._expectOp(')');
                    return {...inner, span: span()} as Expr;
                }
                if (t.text === '{') {
                    let items: Expr[] = [];
                    while (!this._isOp('}')) {
                        items.push(this._expr());
                        if (!this._isOp('}')) {
                            this._expectOp(',');
                        }
                    }
                    this._next();
                    return {k: 'set', items, span: span()};
                }
                break;
        }
        this._pos = first;
        return this._fail(t.kind === 'eof' ? 'The code ended in the middle of a statement.' :
            `Unexpected '${t.text}'.`, t);
    }
}

/**
 * @returns The statements of an OpenQASM program.
 */
function parseQasm(tokens: Token[], source: string): Stmt[] {
    return new QasmParser(tokens, source).parseProgram();
}

export {parseQasm}
export type {ClassicalType, Expr, Modifier, Span, Stmt}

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
 * Splits OpenQASM 2 and 3 source into tokens.
 *
 * Pragmas and annotations are dropped, since they never change what a circuit does. Comments are dropped too, except
 * QubitBoard's own "// @qb ..." comments, which hold gates that only QubitBoard has.
 */

import {CodeError} from "../../CodeError.js"

type TokenKind = 'id' | 'hwq' | 'num' | 'dur' | 'str' | 'op' | 'qb' | 'eof';

interface Token {
    kind: TokenKind;
    text: string;
    /** 1-indexed. */
    line: number;
    /** Offsets into the source. */
    start: number;
    end: number;
}

interface LexResult {
    tokens: Token[];
    /** Whether the code has the comments that QubitBoard writes, so that it should keep one line per column. */
    writtenByQubitBoard: boolean;
}

const QB_PRAGMA = '@qb';
const QB_HEADER = 'One line per column.';

/** Operators, longest first. */
const OPERATORS = [
    '**=', '<<=', '>>=',
    '++', '**', '==', '!=', '<=', '>=', '<<', '>>', '&&', '||', '+=', '-=', '*=', '/=', '%=', '^=', '&=', '|=', '->',
    '(', ')', '[', ']', '{', '}', ',', ';', ':', '+', '-', '*', '/', '%', '^', '&', '|', '~', '!', '<', '>', '=', '@',
    '.'
];

const TIME_UNITS = ['ns', 'us', 'µs', 'ms', 's', 'dt'];

const NUMBER =
    /^(?:0[xX][0-9a-fA-F_]+|0[bB][01_]+|0[oO][0-7_]+|(?:[0-9][0-9_]*\.?[0-9_]*|\.[0-9][0-9_]*)(?:[eE][+-]?[0-9]+)?)/;

function _isIdStart(c: string): boolean {
    return /[A-Za-z_]/.test(c) || c.charCodeAt(0) > 127 && /[\p{L}\p{Nl}]/u.test(c);
}

function _isIdPart(c: string): boolean {
    return _isIdStart(c) || /[0-9]/.test(c);
}

function lexQasm(source: string): LexResult {
    let tokens: Token[] = [];
    let writtenByQubitBoard = false;
    let i = 0;
    let line = 1;
    let lineStart = true;
    let push = (kind: TokenKind, start: number, end: number, text: string = source.substring(start, end)) => {
        tokens.push({kind, text, line, start, end});
        lineStart = false;
    };
    let skipToLineEnd = () => {
        while (i < source.length && source[i] !== '\n') {
            i++;
        }
    };

    while (i < source.length) {
        let c = source[i];
        if (c === '\n') {
            line++;
            i++;
            lineStart = true;
            continue;
        }
        if (/\s/.test(c)) {
            i++;
            continue;
        }

        if (source.startsWith('//', i)) {
            let start = i;
            skipToLineEnd();
            let comment = source.substring(start + 2, i).trim();
            if (comment.startsWith(QB_PRAGMA)) {
                writtenByQubitBoard = true;
                push('qb', start, i, comment.substring(QB_PRAGMA.length));
            } else if (comment.startsWith(QB_HEADER)) {
                writtenByQubitBoard = true;
            }
            continue;
        }
        if (source.startsWith('/*', i)) {
            let close = source.indexOf('*/', i + 2);
            if (close === -1) {
                throw new CodeError("A comment is missing its closing '*/'.", line);
            }
            let end = close + 2;
            for (let k = i; k < end; k++) {
                if (source[k] === '\n') {
                    line++;
                }
            }
            i = end;
            continue;
        }

        // Annotations and pragmas run to the end of the line.
        if (lineStart && (c === '@' && i + 1 < source.length && _isIdStart(source[i + 1]) ||
                c === '#' && source.startsWith('#pragma', i) ||
                /^pragma\b/.test(source.substring(i, i + 7)) && !_isIdPart(source[i + 6] || ' '))) {
            skipToLineEnd();
            continue;
        }

        let start = i;
        if (c === '"') {
            i++;
            while (i < source.length && source[i] !== '"' && source[i] !== '\n') {
                i++;
            }
            if (source[i] !== '"') {
                throw new CodeError('A string is missing its closing quote.', line);
            }
            i++;
            push('str', start, i, source.substring(start + 1, i - 1));
            continue;
        }

        if (c === '$' && /[0-9]/.test(source[i + 1] || '')) {
            i++;
            while (/[0-9]/.test(source[i] || '')) {
                i++;
            }
            push('hwq', start, i);
            continue;
        }

        let num = source.substring(i).match(NUMBER);
        if (num !== null && /[0-9.]/.test(c)) {
            i += num[0].length;
            let after = source.substring(i).match(/^[ \t]*([A-Za-zµ]+)/);
            if (after !== null && TIME_UNITS.indexOf(after[1]) !== -1 &&
                    !_isIdPart(source[i + after[0].length] || ' ')) {
                i += after[0].length;
                push('dur', start, i);
                continue;
            }
            if (source.startsWith('im', i) && !_isIdPart(source[i + 2] || ' ')) {
                throw new CodeError("QubitBoard can't use complex numbers.", line);
            }
            push('num', start, i);
            continue;
        }

        if (_isIdStart(c)) {
            while (i < source.length && _isIdPart(source[i])) {
                i++;
            }
            push('id', start, i);
            continue;
        }

        let op = OPERATORS.find(e => source.startsWith(e, i));
        let text = op !== undefined ? op : c;
        i += text.length;
        push('op', start, i);
    }
    tokens.push({kind: 'eof', text: '', line, start: source.length, end: source.length});
    return {tokens, writtenByQubitBoard};
}

export {lexQasm}
export type {LexResult, Token, TokenKind}

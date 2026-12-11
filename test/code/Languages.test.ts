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

import {Suite, assertThat} from "../TestUtil.js"
import {CODE_LANGUAGES, findCodeLanguage} from "../../src/code/Languages.js"

let suite = new Suite("Languages");

suite.test("openQasmIsTheDefault", () => {
    assertThat(CODE_LANGUAGES[0].id).isEqualTo('openqasm3');
    assertThat(findCodeLanguage('').id).isEqualTo('openqasm3');
    assertThat(findCodeLanguage('cirq').id).isEqualTo('openqasm3');
    assertThat(findCodeLanguage('no-such-language').id).isEqualTo('openqasm3');
});

suite.test("everyLanguageCanBeFoundById", () => {
    assertThat(CODE_LANGUAGES.map(e => e.id)).isEqualTo(['openqasm3', 'qubitboard']);
    for (let language of CODE_LANGUAGES) {
        assertThat(findCodeLanguage(language.id)).isEqualTo(language);
    }
});

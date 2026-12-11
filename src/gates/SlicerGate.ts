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

import {Config} from "../Config.js"
import {Gate, GateBuilder} from "../circuit/Gate.js"
import {GateDrawParams} from "../draw/GateDrawParams.js"
import {GatePainting} from "../draw/GatePainting.js"

/**
 * A barrier that slices the circuit into parts, as in Quirk-E. It has no effect.
 */
let SlicerGate = Gate.buildFamily(1, 16, (span: number, builder: GateBuilder) => builder.
    setSerializedId("Slicer" + span).
    setSymbol("|").
    setTitle("Slicer").
    setBlurb("Slices the circuit into parts. Has no effect on the outcome.").
    setDrawer((args: GateDrawParams) => {
        GatePainting.paintResizeTab(args);
        if (args.isInToolbox || args.isHighlighted) {
            args.painter.fillRect(args.rect,
                args.isHighlighted ? Config.HIGHLIGHTED_GATE_FILL_COLOR : Config.GATE_FILL_COLOR);
            GatePainting.paintOutline(args);
        }
        if (args.isInToolbox) {
            let c = args.rect.center();
            args.painter.strokeDashedLine(c.offsetBy(0, -10), c.offsetBy(0, 10), Config.DEFAULT_STROKE_COLOR, 1,
                [4, 4]);
        } else {
            args.painter.strokeDashedLine(args.rect.topCenter(), args.rect.bottomCenter(), Config.DEFAULT_STROKE_COLOR, 2,
                [4, 8]);
        }
    }).
    markAsNotInterestedInControls().
    promiseHasNoNetEffectOnStateVector());

export {SlicerGate}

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
import {Gates} from "../../src/gates/AllGates.js"
import {DisplayedToolbox} from "../../src/ui/DisplayedToolbox.js"
import {Hand} from "../../src/ui/Hand.js"
import {Painter} from "../../src/draw/Painter.js"
import {Point} from "../../src/math/Point.js"
import {Serializer} from "../../src/circuit/Serializer.js"

let suite = new Suite("SlicerGate");

suite.test("familyOfSizes1To16", () => {
    let ids = Gates.SlicerGate.all.map((g: {serializedId: string}) => g.serializedId);
    assertThat(ids).isEqualTo(Array.from({length: 16}, (_, i) => `Slicer${i + 1}`));
    assertThat(Gates.SlicerGate.ofSize(3).height).isEqualTo(3);
    assertThat(Gates.SlicerGate.ofSize(2).symbol).isEqualTo('|');
    assertTrue(Gates.KnownToSerializer.indexOf(Gates.SlicerGate.ofSize(2)) !== -1);
});

suite.test("inTheToolboxNextToTheSpacer", () => {
    let scalar = Gates.ToolboxGroups.find((g: {hint: string}) => g.hint === 'Scalar');
    assertThat(scalar!.gates.slice(0, 4)).isEqualTo(
        [Gates.SpacerGate, Gates.ZeroGate, Gates.NeGate, Gates.SlicerGate.ofSize(2)]);
});

suite.test("linksKeepIt", () => {
    let json = {cols: [["H"], ["Slicer3"], [1, "X"]]};
    let circuit = Serializer.fromJson(CircuitDefinition, json);
    assertThat(circuit.gateInSlot(1, 0)).isEqualTo(Gates.SlicerGate.ofSize(3));
    assertThat(Serializer.toJson(circuit)).isEqualTo(json);
});

suite.testUsingWebGL("hasNoEffect", () => {
    let withSlicer = Serializer.fromJson(CircuitDefinition, {cols: [["H"], ["Slicer2"], ["•", "X"]]});
    let without = Serializer.fromJson(CircuitDefinition, {cols: [["H"], ["•", "X"]]});
    assertThat(CircuitStats.fromCircuitAtTime(withSlicer, 0).finalState).isApproximatelyEqualTo(
        CircuitStats.fromCircuitAtTime(without, 0).finalState);
});

suite.test("strokeDashedLine", () => {
    let canvas = document.createElement('canvas');
    canvas.width = 5;
    canvas.height = 40;
    new Painter(canvas).strokeDashedLine(new Point(2.5, 0), new Point(2.5, 40), 'black', 1, [4, 4]);
    let column = Array.from({length: 40}, (_, y) => canvas.getContext('2d')!.getImageData(2, y, 1, 1).data[3]);
    // Dashes of 4 pixels with gaps of 4.
    assertThat(column.slice(0, 16).map(alpha => alpha > 128 ? 1 : 0)).isEqualTo(
        [1, 1, 1, 1, 0, 0, 0, 0, 1, 1, 1, 1, 0, 0, 0, 0]);
});

suite.test("drawnInTheToolboxAsADashedLine", () => {
    let box = new DisplayedToolbox('Toolbox', 0, Gates.ToolboxGroups);
    let groupIndex = Gates.ToolboxGroups.findIndex((g: {hint: string}) => g.hint === 'Scalar');
    let rect = box.gateDrawRect(groupIndex, 3);
    let canvas = document.createElement('canvas');
    canvas.width = box.desiredWidth();
    canvas.height = 600;
    box.paint(new Painter(canvas), CircuitStats.EMPTY, Hand.EMPTY);
    let ctx = canvas.getContext('2d')!;
    let darkAt = (y: number) => {
        let [r, g, b] = ctx.getImageData(Math.floor(rect.center().x), Math.floor(y), 1, 1).data;
        return r + g + b < 200;
    };
    let ys = Array.from({length: 20}, (_, i) => rect.center().y - 10 + i);
    assertTrue(ys.some(darkAt));
    assertTrue(!ys.every(darkAt));
});

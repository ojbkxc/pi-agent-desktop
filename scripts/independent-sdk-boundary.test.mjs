import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import test from "node:test";
import {createSdkBoundaryInventory,directPiEdges} from "./independent-sdk-boundary.mjs";

test("literal import inventory separates type-only and executable edges, including subpaths and escapes",()=>{
  const src=String.raw`
    import type { A } from "@earendil-works/pi-one";
    import {type A as B} from "@earendil-works/pi-two";
    export {type A as C} from "@earendil-works/pi-three";
    import {A as D,type E} from "@earendil-works/pi-four";
    type X = import("@earendil-works/pi-five/sub").X;
    export * from "@earendil-works/pi-one";
    const p=import("@earendil-works/pi-six");
    const q=require("@earendil-works/pi-seven");
    const r=require.resolve("@earendil-works/pi-eight");
    import X from "\u0040earendil-works/pi-nine";
    import local from "./not-pi";
    const comment="@earendil-works/pi-not-a-dependency";
  `;
  const kinds=Object.fromEntries(directPiEdges(src,"fixture.ts").map(e=>[e.specifier,e.kind]));
  assert.deepEqual(kinds,{
    "@earendil-works/pi-one":"runtime","@earendil-works/pi-two":"type","@earendil-works/pi-three":"type",
    "@earendil-works/pi-four":"runtime","@earendil-works/pi-five/sub":"type","@earendil-works/pi-six":"runtime",
    "@earendil-works/pi-seven":"runtime","@earendil-works/pi-eight":"runtime","@earendil-works/pi-nine":"runtime",
  });
});

test("independent SDK boundary inventory is exact and reviewed; new workbench modules cannot silently add Pi SDK imports",()=>{
  const baseline=JSON.parse(readFileSync(new URL("../docs/independent-sdk-boundary.json",import.meta.url),"utf8"));
  const actual=createSdkBoundaryInventory();
  const keys=edges=>new Set(edges.map(e=>JSON.stringify(e)));
  const before=keys(baseline.edges),after=keys(actual.edges);
  const added=actual.edges.filter(e=>!before.has(JSON.stringify(e)));
  const removed=baseline.edges.filter(e=>!after.has(JSON.stringify(e)));
  assert.deepEqual({added,removed},{added:[],removed:[]},"Update the reviewed inventory deliberately when changing the SDK boundary; prefer local contracts in new presentation code.");
  assert.equal(baseline.scope,actual.scope);
  assert.equal(baseline.schemaVersion,1);
});

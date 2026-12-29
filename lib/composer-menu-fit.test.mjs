import assert from "node:assert/strict";
import test from "node:test";
import { fitComposerMenu } from "./composer-menu-fit.ts";

test("wrapped narrow triggers fit horizontally and open on the available side", () => {
  const viewport={width:320,height:680,top:0};
  const anchor={left:235,right:290,top:580,bottom:624};
  const fit=fitComposerMenu(anchor,viewport,304,true);
  assert.equal(fit.width,296);
  assert.equal(anchor.left+fit.left,12);
  assert.equal(fit.opensAbove,true);
  assert.ok(fit.maxHeight<=anchor.top-18);
  const nearTop={...anchor,top:15,bottom:59};
  const below=fitComposerMenu(nearTop,viewport,260,false);
  assert.equal(below.opensAbove,false);
  assert.ok(nearTop.left+below.left>=12);
  assert.ok(nearTop.left+below.left+below.width<=308);
});

test("keyboard visual viewport offset bounds menu height from its real top", () => {
  const anchor={left:20,right:160,top:310,bottom:354};
  const fit=fitComposerMenu(anchor,{width:390,height:300,top:110},304,true);
  assert.equal(fit.opensAbove,true);
  assert.equal(fit.maxHeight,182);
  assert.ok(anchor.left+fit.left+fit.width<=378);
});

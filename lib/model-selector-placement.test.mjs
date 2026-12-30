import assert from "node:assert/strict";
import test from "node:test";
import {fitModelSelectorMenu} from "./model-selector-placement.ts";
const geometry=(anchor,viewport={})=>({anchor:{left:250,right:400,top:620,bottom:652,width:150,...anchor},viewport:{left:0,top:0,width:1280,height:760,layoutHeight:760,...viewport}});
const inViewport=(position,view)=>{
 assert.ok(position.left>=view.left&&position.left+position.width<=view.left+view.width);
 const top=position.top??view.layoutHeight-position.bottom-position.maxHeight;
 assert.ok(top>=view.top&&top+position.maxHeight<=view.top+view.height);
};
test("model selector prefers upward when useful, flips when only the other side fits",()=>{
 const normal=geometry({});const up=fitModelSelectorMenu(normal,"up",false);assert.equal("bottom" in up,true);inViewport(up,normal.viewport);
 const high=geometry({top:18,bottom:52,left:1180,right:1270,width:90});const down=fitModelSelectorMenu(high,"up",false);assert.equal("top" in down,true);assert.equal(down.top,58);assert.ok(down.width>=90);inViewport(down,high.viewport);
 const field=geometry({top:30,bottom:64,width:210});assert.equal(fitModelSelectorMenu(field,"auto",false).top,70);
});
test("real visual viewport top/left offsets and distinct layout height bound the portal",()=>{
 const geo=geometry({top:342,bottom:374,left:25,right:305,width:280},{left:20,top:100,width:300,height:300,layoutHeight:800});
 const pos=fitModelSelectorMenu(geo,"up",true);assert.equal(pos.left,28);assert.equal(pos.width,284);assert.equal(pos.bottom,464);inViewport(pos,geo.viewport);
});
test("a very short visual viewport never gets a fake 120px minimum or an offscreen row",()=>{
 const geo=geometry({left:20,right:300,width:280,top:125,bottom:157},{left:0,top:100,width:320,height:80,layoutHeight:700});
 const pos=fitModelSelectorMenu(geo,"up",true);assert.equal(pos.top,108);assert.equal(pos.maxHeight,64);inViewport(pos,geo.viewport);
});

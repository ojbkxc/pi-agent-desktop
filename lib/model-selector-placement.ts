/** Fixed portal placement against the current *visual* viewport. An OS
 * keyboard may shrink and offset that viewport independently of layout height. */
export interface ModelSelectorGeometry {
  anchor: {left:number; right:number; top:number; bottom:number; width:number};
  viewport: {left:number; top:number; width:number; height:number; layoutHeight:number};
}
export function fitModelSelectorMenu({anchor,viewport}:ModelSelectorGeometry,placement:"up"|"auto",mobile:boolean) {
  const margin=8,gap=6;
  const availableWidth=Math.max(0,viewport.width-margin*2);
  const width=Math.min(availableWidth,mobile?availableWidth:Math.max(320,anchor.width));
  const left=mobile?viewport.left+margin:Math.max(viewport.left+margin,Math.min(anchor.left,viewport.left+viewport.width-margin-width));
  const above=Math.max(0,anchor.top-viewport.top-margin-gap);
  const below=Math.max(0,viewport.top+viewport.height-anchor.bottom-margin-gap);
  // Prefer the composer's upward opening only if useful room remains.
  const opensAbove=above>=below||(placement==="up"&&above>=240);
  const space=opensAbove?above:below;
  const viewportRoom=Math.max(0,viewport.height-margin*2);
  // When neither anchored side is usable (e.g. IME viewport), keep a scrollable
  // popup inside the visual viewport rather than overflowing a fake minimum.
  if(space<Math.min(120,viewportRoom)) return {left,width,top:viewport.top+margin,maxHeight:viewportRoom};
  const maxHeight=Math.min(space,Math.max(120,viewport.height*0.6));
  return opensAbove
    ? {left,width,bottom:viewport.layoutHeight-anchor.top+gap,maxHeight}
    : {left,width,top:anchor.bottom+gap,maxHeight};
}

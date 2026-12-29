/** Bounded visual rail geometry, independent of React and message contents. */
export function conversationRailHeight(turnCount:number, availableHeight:number):number {
  if(turnCount<2||availableHeight<=0)return 0;
  return Math.min(turnCount*10-8,Math.floor(availableHeight*0.46),280);
}

/** Sample at most 28 evenly spaced marks plus active/preview, while scrub
 * and keyboard actions continue to address every turn. */
export function conversationRailMarks(turnCount:number, active:number, preview:number|null):number[] {
  const limit=Math.min(turnCount,28);
  if(limit<2)return [];
  const marks=new Set(Array.from({length:limit},(_,i)=>Math.round(i*(turnCount-1)/(limit-1))));
  if(active>=0&&active<turnCount)marks.add(active);
  if(preview!==null&&preview>=0&&preview<turnCount)marks.add(preview);
  return [...marks].sort((a,b)=>a-b);
}
export function conversationRailIndex(offset:number,height:number,count:number):number {
  if(count<2)return 0;
  return Math.min(count-1,Math.round(Math.max(0,Math.min(1,offset/Math.max(height,1)))*(count-1)));
}

export function conversationRailKeyboardIndex(key:string,current:number,count:number):number|null{
  if(count<1)return null;
  const page=Math.max(1,Math.ceil(count/10));
  let target:number;
  switch(key){
    case "Home": target=0;break;
    case "End": target=count-1;break;
    case "ArrowUp":case "ArrowLeft":target=current-1;break;
    case "ArrowDown":case "ArrowRight":target=current+1;break;
    case "PageUp":target=current-page;break;
    case "PageDown":target=current+page;break;
    default:return null;
  }
  return Math.max(0,Math.min(count-1,target));
}


/** A bounded outline of loaded question turns; indices are the original
 * transcript anchors, not filtered row positions. */
export const CONVERSATION_OUTLINE_PAGE_SIZE = 30;
export function filterConversationOutline<T extends {index:number;question:string}>(turns: readonly T[], filter: string): T[] {
  const query = filter.trim().normalize("NFKC").toLowerCase();
  return query ? turns.filter(turn => turn.question.normalize("NFKC").toLowerCase().includes(query)) : [...turns];
}
export function conversationOutlinePage<T>(turns: readonly T[], requestedPage: number) {
  const lastPage = Math.max(0, Math.ceil(turns.length / CONVERSATION_OUTLINE_PAGE_SIZE) - 1);
  const page = Math.max(0, Math.min(lastPage, Math.floor(requestedPage)));
  return { page, lastPage, rows: turns.slice(page * CONVERSATION_OUTLINE_PAGE_SIZE, (page + 1) * CONVERSATION_OUTLINE_PAGE_SIZE) };
}

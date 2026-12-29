/** Per-session admission gate for a team-scoped stop. Does not change normal
 * chat semantics outside the short-lived exact stop operation. */
const READ_ONLY = new Set(["get_state","get_session_stats","get_last_assistant_text","get_tools","get_commands"]);

export class ScopedStopAdmission {
  #mutating = 0;
  #stopping = false;

  enter(type:string,preserveQueued:boolean):()=>void {
    if(READ_ONLY.has(type))return ()=>{};
    if(this.#stopping)throw new Error("负责人暂停操作正在核对，请保留输入并等待结果。");
    if(type==="abort"&&preserveQueued){
      if(this.#mutating>0)throw new Error("负责人仍有待处理的会话操作，请先核对原会话。");
      this.#stopping=true;
      return ()=>{this.#stopping=false;};
    }
    this.#mutating++;
    let released=false;
    return ()=>{if(!released){released=true;this.#mutating--;}};
  }
}

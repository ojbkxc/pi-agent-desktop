// Dedicated packaged-rehearsal receipt observer. Observe actual compiled Next UI;
// Never spoof elements or expose native credentials; only explicit synthetic prompt mode sends.
(async (promptFixture,restartFixture) => {
  const session = "independent-combined-workbench-fixture";
  const title = "combined-workbench-fixed-synthetic-session";
  const reply = "combined-workbench-fixed-synthetic-reply";
  function fixedIdleState(live,session){
    const state=live?.state,queued=state?.queuedMessages;
    if(live?.running!==true||state?.sessionId!==session||typeof state.ownedNativeQueueCaptureObserved!=="boolean"||
      !["isRunning","isAgentRunActive","isStreaming","isPromptRunning","isCompacting","isBashRunning"].every(k=>state[k]===false)||state.pendingMessageCount!==0||
      !["steering","followUp","pending"].every(k=>Array.isArray(queued?.[k])&&queued[k].length===0))return undefined;
    return state.ownedNativeQueueCaptureObserved;
  }
  function stillSelected(href,session,row){return href==="http://127.0.0.1:30142/?session="+session&&!!row?.isConnected&&row.getClientRects().length>0&&row.getAttribute("aria-selected")==="true";}
  const visible = el => !!el && el.getClientRects().length > 0;
  const pause = () => new Promise(resolve => setTimeout(resolve, 200));
  const fixturePrompt="fixture PIXH request",fixtureReply="fixture PIXH response";
  const object=x=>x&&typeof x==="object"&&!Array.isArray(x);
  const fail=code=>Error("packaged-installed-prompt-"+code);
  function exactFixtureText(content){
    if(typeof content==="string")return content;
    if(Array.isArray(content)&&content.length===1&&content[0]?.type==="text"&&typeof content[0].text==="string")return content[0].text;
    return null;
  }
function validFixtureAssistant(m){
 return object(m)&&m.role==="assistant"&&m.provider==="synthetic"&&m.model==="plain"&&m.stopReason==="stop"&&exactFixtureText(m.content)===fixtureReply&&m.usage?.input===11&&m.usage.output===3&&m.usage.totalTokens===14;
}
function createFixturePromptEvents(id){
 let phase="connecting",lastSeq=-1,deltas=0,text="",connected=false;
 return {
  accept(e){
   if(!object(e)||typeof e.type!=="string")throw fail("event-shape");
   if(!connected){
    if(e.type!=="connected"||e.sessionId!==id||typeof e.epoch!=="string"||!e.epoch||!Number.isSafeInteger(e.seq)||e.seq<0||e.running!==false||e.isStreaming!==false)throw fail("connected");
    lastSeq=e.seq;connected=true;phase="idle";return "connected";
   }
   if(e.seq!==undefined){if(!Number.isSafeInteger(e.seq)||e.seq<=lastSeq)throw fail("event-sequence");lastSeq=e.seq;}
   if(/^(?:prompt_error|startup_error|tool_execution_|auto_retry_|extension_ui_request|compaction_|session_shutdown)/.test(e.type)||e.type==="connected")throw fail("unexpected-event");
   if(e.type==="agent_start"){if(phase!=="idle")throw fail("agent-start");phase="running";}
   if(e.type==="message_update"&&e.assistantMessageEvent?.type==="text_delta"){
    const delta=e.assistantMessageEvent.delta;if(phase!=="running"||typeof delta!=="string"||!delta||!fixtureReply.startsWith(text+delta))throw fail("text-delta");text+=delta;deltas++;
   }
   if(e.type==="message_end"&&e.message?.role==="assistant"){if(phase!=="running"||text!==fixtureReply||deltas<2||!validFixtureAssistant(e.message))throw fail("assistant-end");phase="assistant-ended";}
   if(e.type==="agent_end"){if(phase!=="assistant-ended")throw fail("agent-end");phase="agent-ended";}
   if(e.type==="agent_settled"){if(phase!=="agent-ended"||e.aborted!==false||e.subagentsActive===true)throw fail("settled");phase="settled";}
   if(e.type==="prompt_done"){if(phase!=="settled"||e.aborted===true||e.subagentsActive===true)throw fail("prompt-done");phase="done";return "done";}
   return null;
  },
  proof(){if(phase!=="done")throw fail("incomplete");return {streamedTextDeltas:deltas};}
 };
}
  function promptIdle(live,session){return fixedIdleState(live,session)===true&&live.state.model?.provider==="synthetic"&&live.state.model?.id==="plain"&&live.state.autoCompactionEnabled===false&&live.state.autoRetryEnabled===false;}
  async function readPromptState(session,headers){
    const response=await fetch("/api/agent/"+session+"?systemPrompt=0",{headers,redirect:"error",signal:AbortSignal.timeout(5000)});
    if(response.status!==200||!response.body)throw fail("state");
    const reader=response.body.getReader(),decoder=new TextDecoder("utf-8",{fatal:true});let bytes=0,text="";
    try{for(;;){const part=await reader.read();if(part.done)break;bytes+=part.value.byteLength;if(bytes>65536)throw fail("state-bound");text+=decoder.decode(part.value,{stream:true});}text+=decoder.decode();}
    finally{await reader.cancel().catch(()=>{});}
    if(text.includes("synthetic-not-a-real-key"))throw fail("credential");return JSON.parse(text);
  }
  async function observeInstalledPrompt({live,session,headers,identity,instance,row}){
    if(!promptIdle(live,session))throw fail("prompt-policy");
    const controller=new AbortController(),events=createFixturePromptEvents(session);let reader;
    const same=async()=>await identity()===instance&&stillSelected(location.href,session,row);
    try{
      const stream=await fetch("/api/agent/"+session+"/events",{headers,redirect:"error",signal:AbortSignal.any([controller.signal,AbortSignal.timeout(45000)])});
      if(stream.status!==200||!String(stream.headers.get("content-type")).startsWith("text/event-stream")||!stream.body)throw fail("stream");
      reader=stream.body.getReader();const decoder=new TextDecoder("utf-8",{fatal:true});let tail="",total=0,frames=0,clicked=false,done=false;
      while(!done){const chunk=await reader.read();if(chunk.done)throw fail("stream-ended");total+=chunk.value.byteLength;if(total>512*1024)throw fail("stream-bound");tail+=decoder.decode(chunk.value,{stream:true});
        let split;while((split=tail.indexOf("\n\n"))>=0){const frame=tail.slice(0,split);tail=tail.slice(split+2);if(!frame||frame.startsWith(":"))continue;
          if(++frames>512||!frame.startsWith("data: ")||frame.slice(6).includes("\n")||frame.includes("synthetic-not-a-real-key"))throw fail("frame");
          const result=events.accept(JSON.parse(frame.slice(6)));
          if(result==="connected"){
            if(clicked||!await same()||!promptIdle(await readPromptState(session,headers),session))throw fail("preflight");
            const inputs=[...document.querySelectorAll(".chat-input-textarea")].filter(visible),input=inputs[0];
            if(inputs.length!==1||!(input instanceof HTMLTextAreaElement)||input.disabled||input.readOnly||input.value!==""||input.closest("[inert]"))throw fail("composer");
            const setter=Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,"value")?.set;if(!setter)throw fail("composer-input");
            setter.call(input,fixturePrompt);input.dispatchEvent(new Event("input",{bubbles:true}));await pause();
            const buttons=[...document.querySelectorAll(".composer-send-button")].filter(visible),button=buttons[0];
            if(buttons.length!==1||!(button instanceof HTMLButtonElement)||button.disabled||button.closest("[inert]")||input.value!==fixturePrompt||!await same())throw fail("composer-send");
            if(!promptIdle(await readPromptState(session,headers),session)||!await same()||!button.isConnected||button.disabled||input.value!==fixturePrompt)throw fail("composer-stale");
            clicked=true;button.click();
          }
          if(result==="done"){if(!clicked)throw fail("no-admission");done=true;break;}
        }
      }
    }finally{controller.abort();if(reader)await reader.cancel().catch(()=>{});}
    const proof=events.proof();
    for(let i=0;i<50;i++){
      if(!await same())throw fail("selection-stale");
      const reply=[...document.querySelectorAll('[data-message-role="assistant"] .message-assistant-content')].filter(el=>visible(el)&&el.textContent.trim()===fixtureReply);
      if(reply.length===1&&promptIdle(await readPromptState(session,headers),session))return proof.streamedTextDeltas;
      await pause();
    }
    throw fail("pending-or-reply");
  }
  const coldIdentity=async()=>{const r=await fetch("/api/desktop/identity",{redirect:"error",signal:AbortSignal.timeout(5000)}),id=r.headers.get("x-pi-desktop-instance");return r.status===204&&typeof id==="string"&&/^[a-f0-9]{64}$/.test(id)?id:null;};
  async function coldJson(path,headers){
    const response=await fetch(path,{headers:{...headers,"cache-control":"no-cache"},redirect:"error",signal:AbortSignal.timeout(10000)});
    if(response.status!==200||!response.body)throw fail("cold-http");
    const reader=response.body.getReader(),decoder=new TextDecoder("utf-8",{fatal:true});let text="",bytes=0;
    try{for(;;){const chunk=await reader.read();if(chunk.done)break;bytes+=chunk.value.byteLength;if(bytes>512*1024)throw fail("cold-bound");text+=decoder.decode(chunk.value,{stream:true});}text+=decoder.decode();}finally{await reader.cancel().catch(()=>{});}
    if(text.includes("synthetic-not-a-real-key"))throw fail("cold-credential");return JSON.parse(text);
  }
  function coldContext(context){
    const ids=context?.entryIds,m=context?.messages,validId=id=>typeof id==="string"&&/^[A-Za-z0-9_-]{1,128}$/.test(id);
    if(!Array.isArray(ids)||ids.length!==4||ids[0]!=="combined-user"||ids[1]!=="combined-assistant"||ids.some(id=>!validId(id))||new Set(ids).size!==4||context.hasMore!==false||!Array.isArray(m)||m.length!==4||
      m[0]?.role!=="user"||exactFixtureText(m[0].content)!==title||m[1]?.role!=="assistant"||exactFixtureText(m[1].content)!==reply||m[2]?.role!=="user"||exactFixtureText(m[2].content)!==fixturePrompt||!validFixtureAssistant(m[3]))throw fail("cold-history");
    return ids;
  }
  function sameColdHistory(a,b){return !!a&&!!b&&a.leafId===b.leafId&&a.entryIds.length===b.entryIds.length&&a.entryIds.every((id,i)=>id===b.entryIds[i]);}
  async function coldHistory(headers){
    const path="/api/sessions/"+session,detail=await coldJson(path+"?tail=50&wholeTurns=1",headers),context=await coldJson(path+"/context?tail=50&wholeTurns=1",headers);
    const entryIds=coldContext(detail.context),leafId=detail.leafId;
    if(detail.sessionId!==session||detail.info?.id!==session||detail.info?.transient!==false||typeof leafId!=="string"||!/^[A-Za-z0-9_-]{1,128}$/.test(leafId)||!sameColdHistory({entryIds,leafId},{entryIds:coldContext(context.context),leafId:context.leafId}))throw fail("cold-detail");
    return {entryIds,leafId};
  }
  async function coldBeforeSelection(invoke,row){
    const token=await invoke("get_desktop_api_token");if(typeof token!=="string"||!/^[a-f0-9]{64}$/.test(token))throw fail("cold-token");
    const headers={"x-pi-desktop-token":token},instance=await coldIdentity();if(!instance)throw fail("cold-instance");
    const list=await coldJson("/api/sessions?force=1",headers);
    if(!Array.isArray(list.sessions)||list.sessions.length!==1||list.sessions[0]?.id!==session||list.sessions[0]?.firstMessage!==title||list.sessions[0]?.transient===true||!Array.isArray(list.runningSessionIds)||list.runningSessionIds.length!==0||!Array.isArray(list.awaitingInputSessionIds)||list.awaitingInputSessionIds.length!==0)throw fail("cold-catalogue");
    const expected=await coldHistory(headers),state=await readPromptState(session,headers);
    if(!object(state)||Object.keys(state).length!==1||state.running!==false||await coldIdentity()!==instance||location.href!=="http://127.0.0.1:30142/"||!row.isConnected||row.getAttribute("aria-selected")==="true")throw fail("cold-before-selection");
    return {...expected,instance};
  }
  // Safe diagnostic classification on the same strict predicate; neither
  // rendered-only nor partial text, duplicate or hidden rows are accepted.
  function coldVisibility(expected){
    const text=[title,reply,fixturePrompt,fixtureReply];return expected.entryIds.map((id,i)=>{
      const root='[data-entry-id="'+CSS.escape(id)+'"]';
      // The real assistant view repeats the outer turn ID on its inner root.
      // Count distinct turns, not nested metadata for the same turn.
      const entries=[...document.querySelectorAll(root)].filter(el=>!el.parentElement?.closest(root));
      if(entries.length===0)return "entry-missing";
      if(entries.length!==1)return "content-multiple";
      const selector=root+' '+(i%2===0?'.message-user-bubble .markdown-user-message':'.message-assistant-content');
      const all=[...document.querySelectorAll(selector)];
      if(all.length===0)return "content-missing";
      if(all.length!==1)return "content-multiple";
      const rows=all.filter(visible);
      if(rows.length===0)return "content-hidden";
      const actual=rows[0].textContent?.trim()??"";
      if(actual===text[i])return "ok";
      if(typeof rows[0].innerText==="string"&&rows[0].innerText.trim()===text[i])return "rendered-text-exact";
      if(actual.includes(text[i]))return "text-contains";
      return "text-mismatch";
    });
  }
  function visibleColdHistory(expected){return coldVisibility(expected).every(status=>status==="ok");}
  // Emit only the final, fixed four-position classifications; never pass
  // raw DOM contents, IDs, paths, tokens, lengths or other values to IPC.
  function reportColdUiFailure(states){
    if(!states||states.length!==4)return;
    if(states[0]==="entry-missing")checkpoint("cold-ui-0-entry-missing");
    if(states[0]==="content-missing")checkpoint("cold-ui-0-content-missing");
    if(states[0]==="content-hidden")checkpoint("cold-ui-0-content-hidden");
    if(states[0]==="content-multiple")checkpoint("cold-ui-0-content-multiple");
    if(states[0]==="rendered-text-exact")checkpoint("cold-ui-0-rendered-text-exact");
    if(states[0]==="text-contains")checkpoint("cold-ui-0-text-contains");
    if(states[0]==="text-mismatch")checkpoint("cold-ui-0-text-mismatch");
    if(states[0]==="ok")checkpoint("cold-ui-0-ok");
    if(states[1]==="entry-missing")checkpoint("cold-ui-1-entry-missing");
    if(states[1]==="content-missing")checkpoint("cold-ui-1-content-missing");
    if(states[1]==="content-hidden")checkpoint("cold-ui-1-content-hidden");
    if(states[1]==="content-multiple")checkpoint("cold-ui-1-content-multiple");
    if(states[1]==="rendered-text-exact")checkpoint("cold-ui-1-rendered-text-exact");
    if(states[1]==="text-contains")checkpoint("cold-ui-1-text-contains");
    if(states[1]==="text-mismatch")checkpoint("cold-ui-1-text-mismatch");
    if(states[1]==="ok")checkpoint("cold-ui-1-ok");
    if(states[2]==="entry-missing")checkpoint("cold-ui-2-entry-missing");
    if(states[2]==="content-missing")checkpoint("cold-ui-2-content-missing");
    if(states[2]==="content-hidden")checkpoint("cold-ui-2-content-hidden");
    if(states[2]==="content-multiple")checkpoint("cold-ui-2-content-multiple");
    if(states[2]==="rendered-text-exact")checkpoint("cold-ui-2-rendered-text-exact");
    if(states[2]==="text-contains")checkpoint("cold-ui-2-text-contains");
    if(states[2]==="text-mismatch")checkpoint("cold-ui-2-text-mismatch");
    if(states[2]==="ok")checkpoint("cold-ui-2-ok");
    if(states[3]==="entry-missing")checkpoint("cold-ui-3-entry-missing");
    if(states[3]==="content-missing")checkpoint("cold-ui-3-content-missing");
    if(states[3]==="content-hidden")checkpoint("cold-ui-3-content-hidden");
    if(states[3]==="content-multiple")checkpoint("cold-ui-3-content-multiple");
    if(states[3]==="rendered-text-exact")checkpoint("cold-ui-3-rendered-text-exact");
    if(states[3]==="text-contains")checkpoint("cold-ui-3-text-contains");
    if(states[3]==="text-mismatch")checkpoint("cold-ui-3-text-mismatch");
    if(states[3]==="ok")checkpoint("cold-ui-3-ok");
  }
  // A true cold native WebView shares desktop localStorage. Do not race
  // AppShell's own desktop workspace restoration or erase its preferences.
  function expectsColdAppRestore(){
    const raw=window.localStorage.getItem("pi-workspace-v1");
    if(raw===null)return false;
    if(raw.length>65536)throw fail("cold-workspace-bound");
    const workspace=JSON.parse(raw);
    if(!object(workspace))throw fail("cold-workspace");
    if(workspace.sessionId===null||workspace.sessionId===undefined)return false;
    if(workspace.sessionId!==session)throw fail("cold-workspace-session");
    return true;
  }
  let coldExpected=null,coldNavigation=null,coldUiState=null;
  let waitForAppRestore=false;
  let selected = false;
  let readyRow = null;
  let prereqsVerified = null;
  const phases = new Set();
  const checkpoint = phase => {
    const invoke = window.__TAURI_INTERNALS__?.invoke;
    if (!invoke || phases.has(phase)) return;
    phases.add(phase);
    try { void Promise.resolve(invoke("report_independent_packaged_workbench_phase",{phase})).catch(()=>{}); } catch { /* diagnostic only */ }
  };
  try {
    if(restartFixture===true)waitForAppRestore=expectsColdAppRestore();
    for (let i = 0; i < 300; i++) {
      const invoke = window.__TAURI_INTERNALS__?.invoke;
      const nativeMarker = document.documentElement?.classList.contains("native-desktop");
      const productionAssets = !!document.querySelector('script[src^="/_next/static/"]');
      const sidebar = document.querySelector(".sidebar-project-tree");
      const rowTitle = [...document.querySelectorAll(".session-item-title")].find(el => el.textContent.trim() === title);
      const row = rowTitle?.closest("[data-sidebar-tree-row]");
      const selectedUrl = location.search === "?session=" + session;
      const rowSelected = row?.getAttribute("aria-selected") === "true";
      const composer = visible(document.querySelector(".chat-input-textarea"));
      const userHistory = !!document.querySelector('[data-entry-id="combined-user"]')?.textContent.includes(title);
      const assistantHistory = !!document.querySelector('[data-entry-id="combined-assistant"]')?.textContent.includes(reply);
      if (invoke) checkpoint("bridge-ready");
      if (nativeMarker) checkpoint("native-marker");
      if (productionAssets) checkpoint("production-assets");
      if (visible(sidebar)) checkpoint("sidebar-visible");
      if (visible(row)) checkpoint("synthetic-row-visible");
      if (selectedUrl) checkpoint("selection-url");
      if (composer) checkpoint("composer-visible");
      if (rowSelected) checkpoint("synthetic-row-selected");
      if (userHistory) checkpoint("user-history-visible");
      if (assistantHistory) checkpoint("assistant-history-visible");
      // A catalogue row can render before the initial cwd/blank composer is
      // committed. Do not spend the one actual click during that startup
      // transition. Require the real sidebar to report readiness and the
      // same actionable row across two observations of the complete UI.
      const actionable = invoke && nativeMarker && productionAssets && visible(sidebar)
        && sidebar.getAttribute("aria-busy") === "false" && composer
        && visible(row) && row.isConnected && !row.closest("[inert]")
        && row.getAttribute("aria-disabled") !== "true"
        && document.visibilityState === "visible" && document.readyState === "complete"
        && location.pathname === "/" && location.search === "" && !rowSelected;
      if (!selected) {
        if(restartFixture===true&&selectedUrl&&rowSelected&&visible(row)&&row.isConnected){
          // Natural app restore, not an observer click. No assertion of a
          // pre-selection no-live-wrapper observation in this branch.
          selected=true;coldNavigation="app-restored";
        }else if(!(restartFixture===true&&waitForAppRestore)&&actionable&&readyRow===row){
          if(restartFixture===true){coldExpected=await coldBeforeSelection(invoke,row);if(!row.isConnected||row.closest("[inert]")||row.getAttribute("aria-disabled")==="true")throw fail("cold-row-stale");coldNavigation="observer-selected";}
          checkpoint("navigation-ready");
          selected = true;
          row.click();
          checkpoint("synthetic-row-clicked");
        }
        readyRow = actionable ? row : null;
      }
      if (selected && selectedUrl && rowSelected && nativeMarker && productionAssets && visible(sidebar) && composer && userHistory && assistantHistory) {
        if (!prereqsVerified) {
          const token = await invoke("get_desktop_api_token");
          if (typeof token !== "string" || !/^[a-f0-9]{64}$/.test(token)) { checkpoint("token-rejected"); return; }
          checkpoint("token-verified");
          const headers = {"x-pi-desktop-token":token};
          const sessions = await fetch("/api/sessions", {headers,redirect:"error"});
          if (!sessions.ok) { checkpoint("session-http-rejected"); return; }
          checkpoint("session-http-ok");
          const body = await sessions.json();
          if (!Array.isArray(body.sessions) || body.sessions.length !== 1 || body.sessions[0]?.id !== session ||
              !Array.isArray(body.runningSessionIds) || body.runningSessionIds.length !== 0) { checkpoint("session-list-rejected"); return; }
          checkpoint("session-list-verified");
          const update = await fetch("/api/updates?refresh=1", {headers,redirect:"error"});
          if (update.status !== 403 || (await update.json()).error !== "Independent development has no configured release feed") { checkpoint("update-rejected"); return; }
          checkpoint("update-denied");
          prereqsVerified = { headers };
        }
        const { headers } = prereqsVerified;
        // Only the ACTUAL selected, idle fixed session. GET never creates or
        // resumes it; a missing wrapper/response is not compatible evidence.
        const identity = async () => {
          const res=await fetch("/api/desktop/identity",{redirect:"error",signal:AbortSignal.timeout(5000)});
          const value=res.headers.get("x-pi-desktop-instance");
          return res.status===204&&typeof value==="string"&&/^[a-f0-9]{64}$/.test(value)?value:null;
        };
        const instance=await identity();
        const stateResponse=await fetch("/api/agent/"+session+"?systemPrompt=0",{headers,redirect:"error",signal:AbortSignal.timeout(5000)});
        if(!instance||stateResponse.status!==200||!stateResponse.body){checkpoint("session-state-rejected");return;}
        const reader=stateResponse.body.getReader();let bytes=0;const chunks=[];
        try{for(;;){const part=await reader.read();if(part.done)break;bytes+=part.value.byteLength;if(bytes>65536){await reader.cancel();checkpoint("session-state-rejected");return;}chunks.push(part.value);}}
        finally{reader.releaseLock();}
        const buffer=new Uint8Array(bytes);let offset=0;for(const part of chunks){buffer.set(part,offset);offset+=part.byteLength;}
        let live;try{live=JSON.parse(new TextDecoder("utf-8",{fatal:true}).decode(buffer));}catch{checkpoint("session-state-rejected");return;}
        // History renders before the parallel SSE stream finishes initializing
        // the idle wrapper. Wait briefly only for strictly absent wrapper state;
        // reject malformed, queued, active, wrong-session or changed-instance replies.
        if(live&&typeof live==="object"&&!Array.isArray(live)&&Object.keys(live).length===1&&live.running===false){
          if(await identity()!==instance||!stillSelected(location.href,session,row)){checkpoint("session-state-rejected");return;}
          await pause();
          continue;
        }
        const ownedSdkRuntimeObserved=fixedIdleState(live,session);
        if(typeof ownedSdkRuntimeObserved!=="boolean"||await identity()!==instance||!stillSelected(location.href,session,row)){
          checkpoint("session-state-rejected");return;
        }
        checkpoint("session-state-verified");
        if(restartFixture===true){
          if(!promptIdle(live,session)||!["observer-selected","app-restored"].includes(coldNavigation))throw fail("cold-selected-state");
          if(coldNavigation==="app-restored"&&!coldExpected){
            const restored=await coldHistory(headers);
            if(await identity()!==instance||!stillSelected(location.href,session,row))throw fail("cold-restored-stale");
            coldExpected={...restored,instance};
          }
          if(!coldExpected||instance!==coldExpected.instance)throw fail("cold-selected-instance");
          checkpoint("cold-history-api-verified");
          coldUiState=coldVisibility(coldExpected);
          if(!coldUiState.every(status=>status==="ok")){await pause();continue;}
        }
        const common={kind:"real-independent-packaged-workbench",nativeMarker:true,productionAssets:true,sidebar:true,composer:true,syntheticHistory:true,updateDenied:true,idleSessionVerified:true,ownedSdkRuntimeObserved,instanceId:instance};
        let observed={schemaVersion:2,...common,readOnlySession:true};
        if(restartFixture===true){
          const retained=await coldHistory(headers);
          coldUiState=coldVisibility(retained);
          if(!coldUiState.every(status=>status==="ok")){reportColdUiFailure(coldUiState);throw fail("cold-selected-history");}
          if(!sameColdHistory(coldExpected,retained)||await identity()!==instance||!stillSelected(location.href,session,row)||!visibleColdHistory(retained)||!promptIdle(await readPromptState(session,headers),session)||await identity()!==instance||!stillSelected(location.href,session,row))throw fail("cold-selected-history");
          observed={schemaVersion:4,...common,readOnlySession:true,navigationMode:coldNavigation,noLiveBeforeSelection:coldNavigation==="observer-selected",persistedHistoryVerified:true,noComposerSend:true,entryIds:retained.entryIds,leafId:retained.leafId};
        }else if(promptFixture===true){
          if(!ownedSdkRuntimeObserved)throw fail("not-owned");
          const streamedTextDeltas=await observeInstalledPrompt({live,session,headers,identity,instance,row});
          if(await identity()!==instance||!stillSelected(location.href,session,row))throw fail("receipt-stale");
          observed={schemaVersion:3,...common,readOnlySession:false,initialReadOnlySessionVerified:true,actualComposerSend:true,actualReplyVisible:true,agentSettled:true,promptDone:true,streamedTextDeltas};
        }
        const receipt=await invoke("report_independent_packaged_workbench_receipt",{serialized:JSON.stringify(observed)});
        if (receipt.status === "verified") await invoke("quit_app");
        else checkpoint("final-receipt-rejected");
        return;
      }
      await pause();
    }
    if(restartFixture===true)reportColdUiFailure(coldUiState);
    checkpoint("observer-timeout");
  } catch { checkpoint("observer-error"); }
})

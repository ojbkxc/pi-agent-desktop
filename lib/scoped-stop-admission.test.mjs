import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";
const jiti=createJiti(import.meta.url,{alias:{"@":process.cwd()}});
const {ScopedStopAdmission}=await jiti.import("./scoped-stop-admission.ts");

test("scoped stop refuses existing prompt admission, then blocks all new mutations only for its exact session",()=>{
  const lead=new ScopedStopAdmission(),other=new ScopedStopAdmission();
  const prompt=lead.enter("prompt",false);
  assert.throws(()=>lead.enter("abort",true),/待处理/);
  prompt();prompt();
  const stop=lead.enter("abort",true);
  for(const type of ["prompt","steer","follow_up","queue_composer","send_composer_message","take_composer_message","clear_queue","extension_ui_response","abort","compact"]){
    assert.throws(()=>lead.enter(type,false),/正在核对/);
  }
  assert.throws(()=>lead.enter("abort",true),/正在核对/);
  lead.enter("get_state",false)();
  other.enter("prompt",false)();
  stop();
  lead.enter("prompt",false)();
});

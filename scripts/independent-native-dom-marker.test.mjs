import test from "node:test";
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {runInNewContext} from "node:vm";

const script = readFileSync(new URL("../src-tauri/src/shell/windows_desktop_marker.js", import.meta.url), "utf8");
function fixture({rootInitially=false, subframe=false, rootKind="html"}={}) {
  const observers = [], listeners = new Map(), classes = new Set(["notranslate", "theme-x"]);
  let writes = 0;
  const root = {localName:rootKind,isConnected:true,classList:{
    contains: name => classes.has(name),
    add: name => { writes++; classes.add(name); }
  }};
  const document = {documentElement:rootInitially ? root : null,readyState:"loading",
    addEventListener(name,cb,opts){assert.equal(opts.once,true);listeners.set(name,cb);}
  };
  const window = {};window.top = subframe ? {} : window;
  class MutationObserver {
    constructor(callback){this.callback=callback;this.active=false;observers.push(this);}
    observe(target,options){this.target=target;this.options=options;this.active=true;}
    disconnect(){this.active=false;}
  }
  const notify = target => {
    for(const observer of [...observers]) if(observer.active&&observer.target===target) observer.callback([]);
  };
  const start = code => runInNewContext(code,{window,document,MutationObserver});
  const complete = () => {document.readyState="complete";listeners.get("DOMContentLoaded")?.();};
  return {start,document,root,observers,classes,notify,complete,writes:()=>writes};
}
test("Windows document-start marker waits for HTML root and preserves hydration classes",()=>{
  const f=fixture();f.start(script);
  assert.equal(f.writes(),0);assert.equal(f.observers.length,1);
  const rootObserver=f.observers[0];
  assert.equal(rootObserver.target,f.document);
  assert.equal(rootObserver.options.childList,true);
  f.document.documentElement=f.root;f.notify(f.document);
  assert.equal(rootObserver.active,false);
  assert.deepEqual([...f.classes],["notranslate","theme-x","native-desktop"]);
  const attrObserver=f.observers[1];
  assert.equal(attrObserver.options.attributes,true);
  assert.equal(attrObserver.options.attributeFilter.join(","),"class");
  f.complete();assert.equal(f.observers.length,2,"DOMContentLoaded does not double-attach");
  f.classes.delete("native-desktop");f.classes.add("hydrated");f.notify(f.root);
  assert.equal(f.writes(),2);
  assert.deepEqual([...f.classes],["notranslate","theme-x","hydrated","native-desktop"]);
  f.notify(f.root);assert.equal(f.writes(),2,"own mutation has no loop");
});
test("Windows marker handles already-parsed root and detaches on stale root",()=>{
  const f=fixture({rootInitially:true});f.start(script);
  assert.equal(f.writes(),1);assert.equal(f.observers.length,1);
  f.root.isConnected=false;f.document.documentElement={localName:"html"};
  f.classes.delete("native-desktop");f.notify(f.root);
  assert.equal(f.writes(),1);assert.equal(f.observers[0].active,false);
});
test("Windows marker never decorates subframe/non-HTML documents",()=>{
  const child=fixture({rootInitially:true,subframe:true});child.start(script);
  assert.equal(child.writes(),0);assert.equal(child.observers.length,0);
  const svg=fixture({rootInitially:true,rootKind:"svg"});svg.start(script);svg.complete();
  assert.equal(svg.writes(),0);assert.equal(svg.observers.filter(o=>o.active).length,0);
});

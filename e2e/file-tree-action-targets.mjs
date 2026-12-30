// Actual FileExplorer TreeNode; no real filesystem, uploads or model. Replays
// the CI failure from a narrow split: a hover-created Mention covered Open.
import assert from "node:assert/strict";
import {createServer} from "node:http";
import {readFile} from "node:fs/promises";
import {build} from "esbuild";
import {chromium} from "playwright";
import {pinLocale} from "./helpers/locale.mjs";
const source=`
import React,{useState} from "react";
import {createRoot} from "react-dom/client";
import {TreeNode} from "./components/FileExplorer";
import {I18nProvider,useI18n} from "./hooks/useI18n";
function Fixture(){
 const {t,setLocale}=useI18n();window.setFixtureLocale=setLocale;
 const [expanded,setExpanded]=useState(new Set()),[drop,setDrop]=useState(null);
 const common={depth:0,cwd:"/fixture/project",expandedPaths:expanded,onToggleExpanded:(path,open)=>{window.events.push(["folder",path,open]);setExpanded(old=>{const next=new Set(old);open?next.add(path):next.delete(path);return next})},
 onOpenFile:(path,name)=>window.events.push(["open",path,name]),onAtMention:(path,isDir)=>window.events.push(["mention",path,isDir]),highlightedPaths:new Set(),gitStatusByPath:new Map(),changedDirectoryPaths:new Set(),showHidden:false,
 onDropFiles:(directory,items)=>window.events.push(["drop",directory,items.map(item=>item.file?.name??item.name)]),dropTargetPath:drop,onDropTargetChange:setDrop,t};
 return <div style={{width:180,marginTop:12}} data-testid="file-list">
 <TreeNode {...common} node={{name:"preview.html",fullPath:"/fixture/project/preview.html",isDir:false,size:0,loaded:true}}/>
 <TreeNode {...common} node={{name:"folder",fullPath:"/fixture/project/folder",isDir:true,size:0,loaded:true,children:[]}}/>
 </div>;
}
window.events=[];
createRoot(document.getElementById("root")).render(<I18nProvider><Fixture/></I18nProvider>);
`;
const bundle=await build({stdin:{contents:source,resolveDir:process.cwd(),loader:"jsx"},bundle:true,platform:"browser",format:"iife",write:false,jsx:"automatic",define:{"process.env.NODE_ENV":'"production"'}});
const css=(await Promise.all(["app/globals.css","app/settings.css","app/native-theme.css"].map(path=>readFile(path,"utf8")))).map(s=>s.replace(/^@import[^;]*;/gm,"")).join("\n");
const server=createServer((req,res)=>{
 if(req.url==="/bundle.js"){res.setHeader("Content-Type","text/javascript");return res.end(bundle.outputFiles[0].contents);}
 if(req.url==="/style.css"){res.setHeader("Content-Type","text/css");return res.end(css);}
 if(req.url?.includes("type=download")){res.setHeader("Content-Type","text/plain");res.setHeader("Content-Disposition",'attachment; filename="preview.html"');return res.end("synthetic preview");}
 if(req.url!=="/"){res.statusCode=404;return res.end();}
 res.end('<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/style.css"><div id="root"></div><script src="/bundle.js"></script>');
});
await new Promise(resolve=>server.listen(0,"127.0.0.1",resolve));
const base="http://127.0.0.1:"+server.address().port;
let browser;
try{
 browser=await chromium.launch({headless:true,executablePath:process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH||undefined});
 const widths=process.env.FILE_TREE_WIDTH?[Number(process.env.FILE_TREE_WIDTH)]:[1280,390,320];
 const themes=process.env.FILE_TREE_THEME?[process.env.FILE_TREE_THEME]:["light","dark"];
 assert.ok(widths.every(width=>[1280,390,320].includes(width))&&themes.every(theme=>["light","dark"].includes(theme)));
 for(const width of widths)for(const theme of themes){
  const page=await browser.newPage({viewport:{width,height:800},hasTouch:width<=640,colorScheme:theme,reducedMotion:"reduce"});
  await pinLocale(page,"en");
  const errors=[],writes=[],external=[];
  page.on("pageerror",error=>errors.push(error.message));
  await page.route("**/*",route=>{const request=route.request();if(!request.url().startsWith(base)){external.push(request.url());return route.abort();}if(request.method()!=="GET"){writes.push(request.url());return route.abort();}return route.continue();});
  try{
   await page.goto(base);await page.evaluate(theme=>document.documentElement.classList.toggle("dark",theme==="dark"),theme);
   const file=page.getByRole("button").and(page.getByTitle("/fixture/project/preview.html",{exact:true}));
   await file.waitFor();
   // Actual production locator and mouse click, not a coordinate bypass.
   // Reproduce the original hover revealing a secondary action under the
   // center of the primary target in a narrow panel.
   await file.hover({position:{x:5,y:12}});await file.click();
   assert.deepEqual(await page.evaluate(()=>window.events),[["open","/fixture/project/preview.html","preview.html"]],"clicking preview must open only the exact file, never insert a mention");
   const row=page.locator(".file-explorer-entry-row").first();
   const folder=page.getByRole("button").and(page.getByTitle("/fixture/project/folder",{exact:true}));
   const names={en:["Insert path into chat","Download file"],"zh-CN":["将路径插入聊天","下载文件"],"zh-TW":["將路徑插入聊天","下載檔案"]};
   for(const [locale,[mentionLabel,downloadLabel]] of Object.entries(names)){
    await page.evaluate(locale=>window.setFixtureLocale(locale),locale);
    await file.focus();
    const mention=row.getByRole("button",{name:mentionLabel,exact:true}),download=row.getByRole("link",{name:downloadLabel,exact:true});
    await mention.waitFor();await download.waitFor();
    const rect=await file.boundingBox(),m=await mention.boundingBox(),d=await download.boundingBox();
    assert.ok(rect.x+rect.width<=m.x+1&&m.x+m.width<=d.x+1,JSON.stringify({rect,m,d}));
    if(width<=640)assert.ok(rect.height>=44&&m.height>=44&&d.height>=44&&m.width>=44&&d.width>=44);
    await file.press("Enter");
    await mention.focus();await mention.press("Enter");
    if(width<=640){await file.tap();await mention.tap();}
    else{await file.press("Space");await mention.press("Space");}
    // Native keyboard Download must not activate the adjacent primary row.
    await download.focus();
    const downloaded=page.waitForEvent("download");await download.press("Enter");assert.equal((await downloaded).suggestedFilename(),"preview.html");
   }
   await page.evaluate(()=>window.setFixtureLocale("en"));
   await folder.focus();await folder.press("Enter");assert.equal(await folder.getAttribute("aria-expanded"),"true");
   const folderRow=page.locator(".file-explorer-entry-row").nth(1);
   const folderMention=folderRow.getByRole("button",{name:"Insert path into chat",exact:true});
   await folderMention.focus();await folderMention.press("Enter");
   assert.equal(await folder.getAttribute("aria-expanded"),"true","mention keyboard activation must not also toggle folder");
   await folder.evaluate(el=>{const dataTransfer=new DataTransfer();dataTransfer.items.add(new File(["synthetic"],"fixture.txt",{type:"text/plain"}));el.dispatchEvent(new DragEvent("dragover",{bubbles:true,cancelable:true,dataTransfer}));el.dispatchEvent(new DragEvent("drop",{bubbles:true,cancelable:true,dataTransfer}));});
   const events=await page.evaluate(()=>window.events);
   assert.equal(events.filter(event=>event[0]==="open").length,7);
   assert.equal(events.filter(event=>event[0]==="mention"&&event[1]==="preview.html").length,6);
   assert.deepEqual(events.slice(-3),[["folder","/fixture/project/folder",true],["mention","folder",true],["drop","/fixture/project/folder",["fixture.txt"]]]);
   assert.deepEqual(writes,[]);assert.deepEqual(external,[]);assert.deepEqual(errors,[]);
   console.log(`PASS ${width}/${theme}: exact primary click, separate keyboard/touch mention and download, folder DnD, three locales, zero writes`);
  }finally{await page.close();}
 }
}finally{await browser?.close();server.closeAllConnections();await new Promise(resolve=>server.close(resolve));}

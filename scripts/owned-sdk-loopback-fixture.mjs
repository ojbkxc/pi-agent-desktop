/** Fixed synthetic OpenAI-compatible wire fixture. Cannot forward requests,
 * contact a provider, accept arbitrary model/input, or grant runtime authority. */
import {createServer} from "node:http";
export const fixturePrompt="fixture PIXH request";
export const fixtureReply="fixture PIXH response";
export const fixtureParts=["fixture PIXH ","response"];
const fixtureKey="synthetic-not-a-real-key";
export function exactFixtureText(content){
 if(typeof content==="string")return content;
 if(Array.isArray(content)&&content.length===1&&content[0]?.type==="text"&&typeof content[0].text==="string")return content[0].text;
 return null;
}
export const installedFixtureTitle="combined-workbench-fixed-synthetic-session";
export const installedFixtureReply="combined-workbench-fixed-synthetic-reply";
export function exactInstalledFixtureHistory(messages){
 if(!Array.isArray(messages)||messages.some(m=>!m||!["system","user","assistant"].includes(m.role)))return false;
 const history=messages.filter(m=>m.role!=="system");
 return history.length===3&&history[0].role==="user"&&exactFixtureText(history[0].content)===installedFixtureTitle&&
   history[1].role==="assistant"&&exactFixtureText(history[1].content)===installedFixtureReply&&
   history[2].role==="user"&&exactFixtureText(history[2].content)===fixturePrompt;
}
export async function createOwnedPromptTrap(){return createTrap(false);}
export async function createOwnedInstalledPromptTrap(){return createTrap(true);}
async function createTrap(installed){
 let connections=0,requests=0,accepted=0,invalid=0,finished=0,armed=false;
 const server=createServer(async(req,res)=>{
  requests++;
  const deny=()=>{invalid++;if(!res.headersSent)res.writeHead(400);res.end();};
  if(!armed||requests!==1||req.method!=="POST"||req.url!=="/v1/chat/completions"||req.headers.authorization!=="Bearer "+fixtureKey||!/^application\/json(?:;|$)/i.test(req.headers["content-type"]??"")){deny();return;}
  req.setTimeout(5000,()=>req.destroy());
  let body;try{
    const chunks=[];let total=0;
    for await(const part of req){total+=part.length;if(total>256*1024){invalid++;req.destroy();return;}chunks.push(part);}
    body=JSON.parse(Buffer.concat(chunks));
  }catch{if(!res.destroyed)deny();else invalid++;return;}
  if(!body||body.model!=="plain"||body.stream!==true||!Array.isArray(body.messages)||!(installed?exactInstalledFixtureHistory(body.messages):!body.messages.some(m=>!m||!["system","user"].includes(m.role))&&
    body.messages.filter(m=>m.role==="user").length===1&&exactFixtureText(body.messages.find(m=>m.role==="user").content)===fixturePrompt)||
    (body.tools!==undefined&&(!Array.isArray(body.tools)||body.tools.length!==0))){deny();return;}
  accepted++;res.once("finish",()=>finished++);res.writeHead(200,{"content-type":"text/event-stream","cache-control":"no-cache"});
  const frame=(choices,usage)=>res.write("data: "+JSON.stringify({id:"fixture-r49",object:"chat.completion.chunk",created:1,model:"plain",choices,...(usage?{usage}:{})})+"\n\n");
  frame([{index:0,delta:{role:"assistant",content:fixtureParts[0]},finish_reason:null}]);
  frame([{index:0,delta:{content:fixtureParts[1]},finish_reason:null}]);
  frame([{index:0,delta:{},finish_reason:"stop"}]);frame([],{prompt_tokens:11,completion_tokens:3,total_tokens:14});
  res.end("data: [DONE]\n\n");
 });
 server.on("connection",()=>connections++);
 await new Promise((ok,fail)=>{server.once("error",fail);server.listen(0,"127.0.0.1",ok);});
 return {url:`http://127.0.0.1:${server.address().port}/v1`,arm(){if(armed||connections||requests)throw Error("standalone-payload-owned-prompt-trap-state");armed=true;},counts:()=>({connections,requests,accepted,invalid,finished}),close:()=>new Promise((ok,fail)=>{server.close(e=>e?fail(e):ok());server.closeAllConnections();})};
}

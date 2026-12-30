import test from "node:test";
import assert from "node:assert/strict";
import {spawnSync} from "node:child_process";
import {mkdir,mkdtemp,realpath,lstat,link,rm,writeFile,symlink} from "node:fs/promises";
import {join} from "node:path";
import {tmpdir} from "node:os";
import {compilerOutputSource,stageCompilerOutput} from "./independent-compiler-output.mjs";
const targetTriple=process.platform==="win32"?"x86_64-pc-windows-msvc":process.platform==="darwin"?"x86_64-apple-darwin":"x86_64-unknown-linux-gnu";
const ext=process.platform==="win32"?".exe":"";
const makeRoot=async()=>{
  const root=await realpath(await mkdtemp(join(tmpdir(),"pixh-compiler-output-")));
  const debug=join(root,"target",targetTriple,"debug"),binary=join(debug,"pi-agent-desktop"+ext);
  await mkdir(debug,{recursive:true,mode:0o700});
  return {root,debug,binary,targetTriple};
};
test("only exact Cargo intermediate alias admitted before single-link byte copy; outside link and triple link rejected",async()=>{
  const o=await makeRoot();
  try{
    await writeFile(o.binary,"compiler fixture",{mode:0o700});
    const alias=join(o.debug,"deps","pi_agent_desktop-0123456789abcdef"+ext);
    await mkdir(join(o.debug,"deps"));
    await link(o.binary,join(o.root,"foreign"));
    await assert.rejects(compilerOutputSource(o),/alias-scope/);
    await rm(join(o.root,"foreign"));
    await link(o.binary,alias);
    const staged=await stageCompilerOutput(o);
    assert.equal(staged.receipt.cargoSourceLinks,2);
    assert.equal(staged.receipt.verifiedCargoIntermediateAlias,true);
    assert.equal((await lstat(staged.destination)).nlink,1);
    await staged.verify();
    await link(o.binary,join(o.root,"third"));
    await assert.rejects(staged.verify(),/alias-count/);
    await rm(join(o.root,"third"));
    await writeFile(staged.destination,"changed");
    await assert.rejects(staged.verify(),/post-probe/);
  }finally{await rm(o.root,{recursive:true,force:true});}
});
test("redirected compiler artifact refused even when all other bytes ordinary",{skip:process.platform==="win32"},async()=>{
  const o=await makeRoot();
  try{
    await writeFile(join(o.root,"outside"),"unadmitted");
    await symlink(join(o.root,"outside"),o.binary);
    await assert.rejects(stageCompilerOutput(o),/ordinary/);
  }finally{await rm(o.root,{recursive:true,force:true});}
});
test("actual Cargo compiler output and intermediate alias reproduced and isolated",{skip:process.env.PI_TEST_COMPILER_OUTPUT!=="1",timeout:120000},async()=>{
  const o=await makeRoot();
  try{
    await mkdir(join(o.root,"src"));
    await writeFile(join(o.root,"Cargo.toml"),'[package]\nname="pi-agent-desktop"\nversion="0.0.0"\nedition="2024"\n');
    await writeFile(join(o.root,"src","main.rs"),'fn main(){println!("pixh-compiler-fixture");}\n');
    const build=spawnSync("cargo",["build","--offline","--target",targetTriple,"--message-format=json"],{cwd:o.root,env:{...process.env,CARGO_TARGET_DIR:join(o.root,"target")},encoding:"utf8",timeout:90000,maxBuffer:1024*1024});
    assert.equal(build.status,0,build.stderr);
    const r=build.stdout.split("\n").filter(Boolean).map(s=>JSON.parse(s)).find(r=>r.reason==="compiler-artifact"&&r.executable===o.binary);
    assert.ok(r);
    const links=(await lstat(o.binary)).nlink;
    const staged=await stageCompilerOutput(o);
    assert.equal(staged.receipt.cargoSourceLinks,links);
    assert.equal(staged.receipt.payloadLinks,1);
    assert.equal((await lstat(staged.destination)).nlink,1);
    const proc=spawnSync(staged.destination,[],{cwd:o.root,env:{},encoding:"utf8",timeout:5000});
    assert.equal(proc.status,0);assert.equal(proc.stdout.trim(),"pixh-compiler-fixture");
    await staged.verify();
  }finally{await rm(o.root,{recursive:true,force:true});}
});

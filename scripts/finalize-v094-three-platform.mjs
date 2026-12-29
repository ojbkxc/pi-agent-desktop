/** One-time, fail-closed recovery of the exact v0.9.4 stable draft. Not the
 * normal release workflow, not independent-dev, no new builds or private key.
 * Initially verify-only. Publish requires a separately approved prior run. */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, writeFileSync, openSync, closeSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";

const repo = "ojbkxc/pi-agent-desktop", branch = "release/v094-three-platform-finalize", source = "710119e9267cbb90afb726ea377f120590b4daf2";
const oldDraftTarget = "f9219c87d8028d25409549fc29f42a506ebf68af", runId = 52533647774, releaseId = 502156162, version = "0.9.4", tag = "v0.9.4";
const api = `repos/${repo}`, releaseApi = `${api}/releases/${releaseId}`;
const note = "### 本次三平台发行范围（v0.9.4）\nWindows x64、Linux amd64、macOS Intel x64 已提供。macOS Apple Silicon（ARM64/aarch64）暂未发布，待原生 Apple Silicon 构建和签名验收后补充；当前 ARM64 用户请继续使用原已安装版本。本次更新清单不提供 ARM64 下载。设置页仍可能显示新版本，但 ARM64 用户不会收到本版安装包。macOS Intel 为现有 CI ad-hoc 签名构建，未提供 Apple 公证证明。\n\n### Partial platform availability (v0.9.4)\nWindows x64, Linux amd64 and macOS Intel x64 are available. macOS Apple Silicon (ARM64/aarch64) is temporarily omitted pending its native build and signature acceptance. Apple Silicon users should retain their currently installed version; this updater manifest contains no ARM64 entry. Settings may still announce the version. The macOS Intel build is ad-hoc signed by the existing CI; Apple notarization has not been verified.";
const originalAssets = {
  "latest.json": [965833024, 5556, "0de4769462b0ad4d05663ff6c1a8d105124e7de39360976fcb98009eb3387381"],
  "Pi.Agent_0.9.4_amd64.deb": [965475034,105580406,"0fa9597040d2a49b708bf962e43afccc0d8e6370461a40bdcbfd9b688cdafd66"],
  "Pi.Agent_0.9.4_amd64.deb.sig": [965475390,432,"2cabd03d2d4b913747cdb1d6b3bc00e6c0075d86d2040dd4b1569c3dcbb9ad60"],
  "Pi.Agent_0.9.4_macOS_x64.app.tar.gz": [965831395,92090463,"9abd95ebe49831a4d56b671ea4f8f691a62dfb140d33ee40290bc76ce665daac"],
  "Pi.Agent_0.9.4_macOS_x64.app.tar.gz.sig": [965832851,424,"29502ca302f0f5c25b17b7208bcfc81fd2eaf926ab795772ea940c0be7a74aeb"],
  "Pi.Agent_0.9.4_macOS_x64.dmg": [965831071,90887736,"527573c6e6db81e35cdc6597046c7b43bdfa227a7e7d90fa65c10917c8761081"],
  "Pi.Agent_0.9.4_x64-setup.exe": [965434416,52972892,"d449cac8090b9d4ebd14828c7c5cab17f9f3b3510e1fa887728fe43817ef5280"],
  "Pi.Agent_0.9.4_x64-setup.exe.sig": [965434796,436,"5949cec352b8ce7a1865bd0b7fcc235b6ea4d74392962c44e353e806b2c674f3"],
};
const platforms = {
  "windows-x86_64": "Pi.Agent_0.9.4_x64-setup.exe", "windows-x86_64-nsis": "Pi.Agent_0.9.4_x64-setup.exe",
  "linux-x86_64": "Pi.Agent_0.9.4_amd64.deb", "linux-x86_64-deb": "Pi.Agent_0.9.4_amd64.deb",
  "darwin-x86_64": "Pi.Agent_0.9.4_macOS_x64.app.tar.gz", "darwin-x86_64-app": "Pi.Agent_0.9.4_macOS_x64.app.tar.gz",
};
const componentDigest = "58075b5be1ca29635f0b01886c759083afff917b3a105c58b5d384f9478131af";
const hash = bytes => createHash("sha256").update(bytes).digest("hex");
const sorted = values => [...values].sort();
const work = mkdtempSync(join(tmpdir(), "v094-verified-draft-"));
let phase="workflow-context", operation="none", commandFailure=null;
const safeEnv = Object.fromEntries(Object.keys(process.env).filter(key => ["PATH","HOME","GH_TOKEN","GITHUB_TOKEN","SYSTEMROOT","WINDIR","TMPDIR","TMP","TEMP"].includes(key.toUpperCase())).map(key => [key,process.env[key]]));
function command(program,args,options={}) {
  const result = spawnSync(program,args,{env:safeEnv,encoding:options.encoding??"utf8",maxBuffer:32*1024*1024,stdio:options.stdio??"pipe"});
  if(result.status!==0) {
    const http=String(result.stderr??"").match(/\bHTTP ([1-5][0-9]{2})\b/);
    const spawnCode=["ENOENT","EACCES","ENOBUFS","ETIMEDOUT"].includes(result.error?.code)?result.error.code:null;
    commandFailure={program,exitCode:Number.isInteger(result.status)?result.status:null,httpStatus:http?Number(http[1]):null,spawnCode};
    throw new Error("bounded command failure");
  }
  return result.stdout;
}
function github(...args) {
  const endpoint=args.find(a=>typeof a==="string"&&(a.startsWith(api+"/")||a.startsWith("https://uploads.github.com/")) )||"";
  operation=endpoint.includes("/actions/runs/")?(endpoint.includes("/jobs?")?"workflow-job-list":"workflow-run-metadata"):
    endpoint.includes("/releases/assets/")?"release-asset-metadata":
    endpoint.startsWith("https://uploads.github.com/")?"component-asset-upload":
    endpoint.includes("/git/refs")?"tag-create":
    endpoint.endsWith("/releases/latest")?"latest-release-readback":
    endpoint===releaseApi?(args.includes("PATCH")?"draft-update":"draft-release-metadata"):"other-github-api";
  return JSON.parse(command("gh",["api",...args]));
}
const git = (...args) => command("git",args).trim();
function tagTarget() {
  operation="tag-readback";
  const result=spawnSync("gh",["api",`${api}/git/ref/tags/${tag}`],{env:safeEnv,encoding:"utf8"});
  if(result.status===0) {const ref=JSON.parse(result.stdout);assert.equal(ref.object.type,"commit");return ref.object.sha;}
  assert.match(result.stderr||"",/HTTP 404/);return null;
}
function readDraft() {
  const d=github(releaseApi);
  assert.equal(d.id,releaseId);assert.equal(d.tag_name,tag);assert.equal(d.name,`pi-agent-desktop ${tag}`);
  assert.equal(d.draft,true);assert.equal(d.prerelease,false);assert.equal(d.published_at,null);
  assert.ok([oldDraftTarget,source].includes(d.target_commitish));
  assert.ok(typeof d.body==="string"&&!d.body.includes(note));
  assert.ok(tagTarget()===null||tagTarget()===source,"existing tag must point to exact build");
  return d;
}
function verifyOriginalRun() {
  phase="original-run-provenance";
  const run=github(`${api}/actions/runs/${runId}`);
  assert.equal(run.id,runId);assert.equal(run.head_sha,source);assert.equal(run.head_branch,"main");assert.equal(run.status,"completed");assert.equal(run.conclusion,"failure");assert.equal(run.run_attempt,4);
  const jobs=github(`${api}/actions/runs/${runId}/jobs?filter=latest&per_page=100`).jobs;
  for(const [prefix, names] of [
    ["build (windows-latest, x86_64-pc-windows-msvc",["Pi.Agent_0.9.4_x64-setup.exe","Pi.Agent_0.9.4_x64-setup.exe.sig"]],
    ["build (ubuntu-24.04, x86_64-unknown-linux-gnu",["Pi.Agent_0.9.4_amd64.deb","Pi.Agent_0.9.4_amd64.deb.sig"]],
    ["build (macos-26, x86_64-apple-darwin",["Pi.Agent_0.9.4_macOS_x64.app.tar.gz","Pi.Agent_0.9.4_macOS_x64.app.tar.gz.sig","Pi.Agent_0.9.4_macOS_x64.dmg","latest.json"]],
  ]) {
    const matches=jobs.filter(j=>j.name.startsWith(prefix));assert.equal(matches.length,1);const j=matches[0];
    assert.equal(j.head_sha,source);assert.equal(j.conclusion,"success");
    const sign=j.steps.find(s=>s.name==="Build, sign, and upload updater artifacts");assert.equal(sign?.conclusion,"success");
    for(const n of names){const a=github(`${api}/releases/assets/${originalAssets[n][0]}`);assert.ok(Date.parse(a.created_at)>=Date.parse(sign.started_at)&&Date.parse(a.created_at)<=Date.parse(j.completed_at),"asset creation must be within verified signing job");}
  }
  const arm=jobs.filter(j=>j.name.startsWith("build (macos-26, aarch64-apple-darwin"));assert.equal(arm.length,1);assert.equal(arm[0].conclusion,"cancelled");assert.equal(arm[0].runner_id,0);assert.deepEqual(arm[0].steps,[]);
  assert.equal(jobs.find(j=>j.name==="manifest")?.conclusion,"skipped");
}
function downloadAsset(id,path,expectedDigest,expectedSize){
  operation="release-asset-download";
  const fd=openSync(path,"wx",0o600);
  try {command("gh",["api","-H","Accept: application/octet-stream",`${api}/releases/assets/${id}`],{stdio:["ignore",fd,"pipe"]});}finally{closeSync(fd);}
  assert.equal(statSync(path).size,expectedSize);assert.equal(hash(readFileSync(path)),expectedDigest);
}
function b64(text){const value=text.trim();assert.match(value,/^[A-Za-z0-9+/]+={0,2}$/);const bytes=Buffer.from(value,"base64");assert.equal(bytes.toString("base64"),value);return bytes;}
function verifyEvidence() {
  verifyOriginalRun();phase="draft-identity";const d=readDraft();assert.deepEqual(sorted(d.assets.map(a=>a.name)),sorted(Object.keys(originalAssets)));
  phase="draft-asset-download-and-sha256";
  for(const a of d.assets){const [id,size,digest]=originalAssets[a.name];assert.equal(a.id,id);assert.equal(a.state,"uploaded");assert.equal(a.size,size);assert.equal(a.digest,`sha256:${digest}`);downloadAsset(id,join(work,a.name),digest,size);}
  phase="updater-platform-signature-coverage";
  const old=JSON.parse(readFileSync(join(work,"latest.json"),"utf8"));assert.equal(old.version,version);assert.ok(typeof old.notes==="string");assert.ok(Number.isFinite(Date.parse(old.pub_date)));
  // Do not modify any existing updater metadata. A stale ARM alias or any
  // unexpected key is a blocker, not permission to rewrite the updater.
  assert.deepEqual(sorted(Object.keys(old.platforms)),sorted(Object.keys(platforms)));
  for(const [key,file] of Object.entries(platforms)){
    const entry=old.platforms[key];assert.ok(entry,"required updater platform missing");assert.deepEqual(sorted(Object.keys(entry)),["signature","url"]);
    assert.equal(entry.url,`https://api.github.com/repos/${repo}/releases/assets/${originalAssets[file][0]}`);
    assert.equal(entry.signature,readFileSync(join(work,`${file}.sig`),"utf8"));
  }
  phase="actual-minisign-verification";operation="minisign-verify";
  const publicKey=b64(process.env.TAURI_UPDATER_PUBLIC_KEY||"");assert.match(publicKey.toString("utf8"),/^untrusted comment:[^\r\n]+\r?\nRW[A-Za-z0-9+/=]+/);
  const keyPath=join(work,"public.minisign");writeFileSync(keyPath,publicKey,{flag:"wx",mode:0o600});
  for(const file of new Set(Object.values(platforms))){const sig=join(work,`${file}.minisig`);writeFileSync(sig,b64(readFileSync(join(work,`${file}.sig`),"utf8")),{flag:"wx",mode:0o600});command("minisign",["-Vm",join(work,file),"-p",keyPath,"-x",sig,"-q"]);}
  phase="exact-component-manifest";operation="component-source-read";
  const component=command("git",["show",`${source}:src-tauri/resources/component-versions.json`],{encoding:"buffer"});assert.equal(hash(component),componentDigest);writeFileSync(join(work,"component-versions.json"),component,{flag:"wx"});
  return {draft:d,latestDigest:originalAssets["latest.json"][2],latestSize:originalAssets["latest.json"][1],componentSize:component.length};
}
function upload(name,path,digest,size){
  const a=github("-X","POST","-H","Content-Type: application/json",`https://uploads.github.com/repos/${repo}/releases/${releaseId}/assets?name=${encodeURIComponent(name)}`,"--input",path);
  assert.equal(a.name,name);assert.equal(a.state,"uploaded");assert.equal(a.size,size);assert.equal(a.digest,`sha256:${digest}`);
  downloadAsset(a.id,join(work,`readback-${name}`),digest,size);return a.id;
}
function verifyPriorRun(prior){
  phase="prior-approved-read-only-run";
  assert.match(prior,/^[1-9]\d+$/);assert.notEqual(prior,process.env.GITHUB_RUN_ID);
  const r=github(`${api}/actions/runs/${prior}`);assert.equal(r.head_branch,branch);assert.equal(r.status,"completed");assert.equal(r.conclusion,"success");assert.equal(r.event,"push");assert.equal(r.name,"One-off v0.9.4 three-platform recovery");
  const jobs=github(`${api}/actions/runs/${prior}/jobs?filter=latest&per_page=100`).jobs;
  assert.equal(jobs.find(j=>j.name==="Verify existing draft and signed assets")?.conclusion,"success");
  assert.equal(jobs.find(j=>j.name==="Publish explicitly approved partial draft")?.conclusion,"skipped");
  assert.equal(git("diff","--name-only",r.head_sha,"HEAD"),"","approval commit must not change verified workflow/script contents");
}
try {
  assert.equal(process.env.GITHUB_ACTIONS,"true");assert.equal(process.env.GITHUB_REPOSITORY,repo);assert.equal(process.env.GITHUB_REF,`refs/heads/${branch}`);
  assert.deepEqual(sorted(git("diff","--name-only",source,"HEAD").split("\n").filter(Boolean)),sorted([".github/workflows/finalize-v094-three-platform.yml","scripts/finalize-v094-three-platform.mjs"]));
  const mode=process.argv[2];assert.ok(mode==="verify"||mode==="publish");
  if(mode==="publish"){
    const match=/^Approve verified v0\.9\.4 three-platform release ([1-9]\d+)$/.exec(process.env.APPROVAL_MESSAGE||"");assert.ok(match,"explicit approval commit with prior verified run ID required");verifyPriorRun(match[1]);
  }
  const proof=verifyEvidence();console.log(JSON.stringify({scope:"exact-three-platform-v094",source,originalRun:runId,releaseId,verifiedAssets:Object.keys(originalAssets).length,verifiedMinisignPlatforms:3,componentDigest,latestDigest:proof.latestDigest,published:false}));
  if(mode==="publish"){
    // All original bytes and signatures are verified first. Existing updater
    // and installer assets remain byte-for-byte unchanged; only add the exact
    // missing component manifest. Any unexpected updater map stops earlier.
    phase="draft-component-upload-and-readback";
    const componentId=upload("component-versions.json",join(work,"component-versions.json"),componentDigest,proof.componentSize);
    phase="draft-target-and-final-asset-set";
    const updated=github("-X","PATCH",releaseApi,"-f",`target_commitish=${source}`,"-f",`body=${proof.draft.body}\n\n${note}`);
    assert.equal(updated.draft,true);assert.equal(updated.target_commitish,source);
    const finalAssets=github(releaseApi).assets;
    assert.deepEqual(sorted(finalAssets.map(a=>a.name)),sorted([...Object.keys(originalAssets),"component-versions.json"]));
    for(const a of finalAssets){if(a.name==="component-versions.json"){assert.equal(a.id,componentId);assert.equal(a.digest,`sha256:${componentDigest}`);}else{const [id,size,digest]=originalAssets[a.name];assert.equal(a.id,id);assert.equal(a.size,size);assert.equal(a.digest,`sha256:${digest}`);}}
    phase="create-and-verify-exact-tag";
    if(tagTarget()===null)github("-X","POST",`${api}/git/refs`,"-f",`ref=refs/tags/${tag}`,"-f",`sha=${source}`);
    assert.equal(tagTarget(),source);
    phase="publish-and-readback";
    const published=github("-X","PATCH",releaseApi,"-F","draft=false","-F","prerelease=false","-f","make_latest=true","-f",`target_commitish=${source}`);
    assert.equal(published.draft,false);assert.equal(published.prerelease,false);assert.equal(published.tag_name,tag);assert.equal(tagTarget(),source);
    const latest=github(`${api}/releases/latest`);assert.equal(latest.id,releaseId);
    console.log(JSON.stringify({published:true,releaseId,tag,source,platforms:Object.keys(platforms),arm64:"omitted-pending-verification",componentDigest,latestDigest:proof.latestDigest}));
  }
} catch(error){const type=["AssertionError","Error","SyntaxError","TypeError"].includes(error?.name)?error.name:"UnknownError";console.error(JSON.stringify({status:"stopped",phase,operation,errorType:type,commandFailure,releaseId,source}));process.exitCode=1;} finally{rmSync(work,{recursive:true,force:true});}

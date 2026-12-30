import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";
const jiti=createJiti(import.meta.url,{tsconfigPaths:true});
const {decodeCompatibleRelease}=await jiti.import("./app-release-evidence.ts");
const {APP_REPOSITORY,APP_VERSION}=await jiti.import("./branding.ts");
const [major,minor,patch]=APP_VERSION.split('.').map(Number),newer=`${major}.${minor}.${patch+1}`,older=patch>0?`${major}.${minor}.${patch-1}`:minor>0?`${major}.${minor-1}.0`:`${major-1}.0.0`;
const component=(status='available',version=newer,extra={})=>({project:'pi-agent-desktop',name:'pi-agent-desktop',repository:APP_REPOSITORY,currentVersion:APP_VERSION,releaseStatus:status,latestVersion:status==='available'?version:null,releaseUrl:status==='available'?`https://github.com/${APP_REPOSITORY}/releases/tag/v${version}`:null,updateAvailable:status==='available'&&version===newer,...extra});
const decode=(value,other={})=>decodeCompatibleRelease({components:[value],...other});
test('only exact repo, tag, version and newer metadata permit a compatible release listing',()=>{
 assert.equal(decode(component()).kind,'available');assert.equal(decode(component('available',APP_VERSION)).kind,'latest');assert.equal(decode(component('available',older)).kind,'ahead');
 for(const bad of [component('available',newer,{repository:'foreign/repo'}),component('available',newer,{releaseUrl:'https://github.com/foreign/repo/releases/tag/v'+newer}),component('available',newer,{releaseUrl:`https://github.com/${APP_REPOSITORY}/releases/tag/v0.0.1`}),component('available',newer,{releaseUrl:`https://github.com/${APP_REPOSITORY}/releases/tag/v${newer}?next=foreign`}),component('available',newer,{updateAvailable:false}),component('available',newer,{currentVersion:older})]) assert.equal(decode(bad).kind,'unverified');
});
test('cached check failure and missing/unpublished/malformed release are never verified latest or installable',()=>{
 assert.equal(decode(component(),{errors:[{project:'pi-agent-desktop',message:'fixture offline'}]}).kind,'failed');
 assert.equal(decode(component('unpublished')).kind,'unpublished');assert.equal(decode(component('unknown')).kind,'unverified');assert.equal(decodeCompatibleRelease({components:[]}).kind,'unverified');assert.equal(decodeCompatibleRelease({components:[component(),component()]}).kind,'unverified');assert.equal(decode(component(),{errors:'invalid'}).kind,'unverified');
});
test('optional malformed highlights cannot crash an otherwise verified release',()=>{assert.equal(decode(component('available',newer,{highlights:{en:null,zh:12}})).highlights,undefined);});

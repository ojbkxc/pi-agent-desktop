/**
 * Offline PIXH packaging projection. This uses the exact installed, lock-pinned
 * Tauri CLI schema and current compatible platform inputs. It is NOT a build
 * configuration writer, signing workflow, package builder, or release action.
 */
import {createHash} from "node:crypto";
import {readFileSync} from "node:fs";
import {createRequire} from "node:module";
import {resolve} from "node:path";
import {pathToFileURL} from "node:url";
import {isDeepStrictEqual as equal} from "node:util";
import Ajv from "ajv";
import addFormats from "ajv-formats";
import {inspectIndependentRelease} from "./independent-release-preflight.mjs";
const require=createRequire(import.meta.url);
const read=path=>readFileSync(new URL("../"+path,import.meta.url));
const json=path=>JSON.parse(read(path));
const hash=bytes=>createHash("sha256").update(bytes).digest("hex");
const draft=json("scripts/fixtures/pixh-release-public-plan.draft.json");
const stable=json("src-tauri/tauri.conf.json");
const windows=json("src-tauri/tauri.windows.conf.json");
const linux=json("src-tauri/tauri.linux.conf.json");
const stableWorkflow=read(".github/workflows/release.yml").toString("utf8");
const stableHelper=read("desktop/server-helper-Info.plist").toString("utf8");
const fixedIdentityFields=["productName","appIdentifier","packageName","binaryName","repository","updateFeed","tagPrefix"];
const fixedBrand={productName:"PIXH",appIdentifier:"com.ojbkxc.pixh",packageName:"pixh",binaryName:"pixh",repository:"ojbkxc/PIXH",updateFeed:"https://github.com/ojbkxc/PIXH/releases/latest/download/latest.json",tagPrefix:"pixh-v"};
const blockedCapability={identifier:"pixh-public-packaging-blocked",description:"Inactive public packaging projection, no local or remote IPC authority",local:false,windows:[],webviews:[],permissions:[]};
const targets=[
  {platform:"windows",architecture:"x64",triple:"x86_64-pc-windows-msvc",bundles:["nsis"],nodePath:"resources/node/node.exe",npmPath:"resources/node/node_modules/npm",binary:"pixh.exe"},
  {platform:"linux",architecture:"x64",triple:"x86_64-unknown-linux-gnu",bundles:["deb"],nodePath:"resources/node/node",npmPath:"resources/node/node_modules/npm",binary:"pixh"},
  {platform:"macos",architecture:"arm64",triple:"aarch64-apple-darwin",bundles:["app","dmg"],nodePath:"resources/PIXH Server.app/Contents/MacOS/node",npmPath:"resources/PIXH Server.app/Contents/MacOS/node_modules/npm",binary:"pixh"},
  {platform:"macos",architecture:"x64",triple:"x86_64-apple-darwin",bundles:["app","dmg"],nodePath:"resources/PIXH Server.app/Contents/MacOS/node",npmPath:"resources/PIXH Server.app/Contents/MacOS/node_modules/npm",binary:"pixh"},
];
const fail=code=>new Error("pixh-packaging-"+code);
const reserved=value=>typeof value==="string"&&["pixh","pixh.exe","com.ojbkxc.pixh"].includes(value.trim().toLowerCase());
const merge=(base,overlay)=>{
  if(!overlay||typeof overlay!=="object"||Array.isArray(overlay))return structuredClone(overlay);
  const result=base&&typeof base==="object"&&!Array.isArray(base)?structuredClone(base):{};
  for(const [key,value] of Object.entries(overlay)){
    if(value===null)delete result[key];
    else result[key]=merge(result[key],value);
  }
  return result;
};
function stablePlatform(platform){
  return platform==="windows"?merge(stable,windows):platform==="linux"?merge(stable,linux):stable;
}
function plistValue(key){
  return new RegExp("<key>"+key+"</key>\\s*<string>([^<]*)</string>").exec(stableHelper)?.[1];
}
function checkActualInputs(){
  if(!fixedIdentityFields.every(key=>draft[key]===fixedBrand[key]))throw fail("draft-identity-drift");
  if(stable.identifier!=="com.abcwyc.pi-agent"||stable.productName!=="Pi Agent"||stable.bundle.active!==true||
    stable.plugins.updater.endpoints[0]===fixedBrand.updateFeed||stable.mainBinaryName&&reserved(stable.mainBinaryName))throw fail("compatible-config-drift");
  for(const file of ["dev","nonprobe","packaged-rehearsal"]){
    const config=json("src-tauri/tauri.independent."+file+".conf.json");
    if(config.identifier!=="com.ojbkxc.pi-agent-independent-dev"||config.productName!=="PIXH (Development)"||config.bundle.active!==false||
      config.bundle.createUpdaterArtifacts!==false||!equal(config.plugins.updater.endpoints,[])||config.plugins.updater.pubkey!=="")throw fail("development-config-drift");
  }
  if(plistValue("CFBundleIdentifier")!==stable.identifier||plistValue("CFBundleExecutable")!=="node"||
    plistValue("CFBundleName")!=="Pi Agent Server"||!/<key>LSBackgroundOnly<\/key>\s*<true\/>/.test(stableHelper))throw fail("compatible-helper-drift");
  for(const row of targets){
    const config=stablePlatform(row.platform);
    if(!equal(config.bundle.targets,row.bundles)||!stableWorkflow.includes("target: "+row.triple))throw fail("compatible-target-drift");
  }
  if(windows.bundle.windows.nsis.installerHooks!=="installer-hooks.nsh"||
    !linux.bundle.linux.deb.depends.includes("libwebkit2gtk-4.1-0")||
    !stable.bundle.resources.includes("resources/Pi Agent Server.app")||
    !windows.bundle.resources.includes("resources/node")||!linux.bundle.resources.includes("resources/node"))throw fail("compatible-layout-drift");
  // Existing stable implementation and launch tooling cannot be used as the
  // source for a public PIXH build. Detect the actual shared version path too.
  // These are actual checked-in compatible launcher/stager/hook inputs,
  // not a claim that PIXH already has a platform runtime implementation.
  const launcher=read("src-tauri/src/lib.rs").toString("utf8");
  const stager=read("scripts/prepare-desktop.mjs").toString("utf8");
  const hook=read("src-tauri/installer-hooks.nsh").toString("utf8");
  if(!launcher.includes("resources/Pi Agent Server.app/Contents/MacOS/node")||
    !launcher.includes("resources/node/node.exe")||!launcher.includes("PI_DESKTOP_NODE")||
    !stager.includes("server-helper-Info.plist")||!stager.includes("resources")||
    !hook.includes('RMDir /r "$INSTDIR\\resources\\server\\node_modules"'))throw fail("compatible-launcher-stage-hook-drift");
  if(stable.version!=="pi-agent-desktop-package.json"||
    json("src-tauri/pi-agent-desktop-package.json").name!=="pi-agent-desktop"||
    !/\[package\]\s*name\s*=\s*"pi-agent-desktop"/.test(read("src-tauri/Cargo.toml").toString("utf8")))throw fail("compatible-binary-or-version-drift");
}

function exactPublicPlan(plan){
  const report=inspectIndependentRelease(plan);
  const issues=[...report.issues];
  if(!plan||typeof plan!=="object"||Array.isArray(plan))return {status:"invalid",issues:[{field:"input",status:"invalid",code:"expected-public-config-object"}]};
  for(const field of fixedIdentityFields)if(plan[field]!==fixedBrand[field])issues.push({field,status:"invalid",code:"not-approved-pixh-identity"});
  if(plan.version==="0.0.0")issues.push({field:"version",status:"invalid",code:"reserved-schema-placeholder-version"});
  return {status:issues.some(i=>i.status==="invalid")?"invalid":issues.length?"missing":"ready",issues};
}
function platformResources(platform){
  // The PUBLIC stage is deliberately distinct and unbuilt; Tauri's resource
  // map preserves the intended destination layout without reading or writing
  // either stable resources or the current development overlay.
  const prefix="resources/pixh-candidate/";
  return {
    [prefix+"server/"]:"resources/server/",
    ...(platform==="macos"?{[prefix+"PIXH Server.app/"]:"resources/PIXH Server.app/"}:{[prefix+"node/"]:"resources/node/"}),
    [prefix+"component-versions.json"]:"resources/component-versions.json",
    [prefix+"notices/"]:"resources/notices/",
  };
}
/** Construct non-executable in-memory *projections* for validation. The
 * version 0.0.0 is only a schema placeholder, never a release or selected
 * version; no Tauri config is written or handed to the build CLI. */
export function createBlockedPixhProjections(plan=draft){
  checkActualInputs();
  const publicPlan=exactPublicPlan(plan);
  if(publicPlan.status==="invalid")throw fail("public-plan-invalid");
  const version=plan.version||"0.0.0";
  return targets.map(row=>projectionFor(row,version));
}
function projectionFor(row,version){
    const current=stablePlatform(row.platform);
    const config={
      $schema:stable.$schema,
      productName:fixedBrand.productName,identifier:fixedBrand.appIdentifier,mainBinaryName:fixedBrand.binaryName,version,
      build:{beforeDevCommand:"",beforeBuildCommand:"",beforeBundleCommand:"",frontendDist:"../desktop/pixh-public-frontend"},
      // Tauri's actual schema says an empty capability list selects ALL
      // capability files. Use one explicit inline no-authority capability.
      app:{windows:[],macOSPrivateApi:row.platform==="macos",enableGTKAppId:row.platform==="linux",
        security:{csp:"default-src 'none'; object-src 'none'; base-uri 'none'",capabilities:[structuredClone(blockedCapability)]}},
      bundle:{
        active:false,targets:[...row.bundles],createUpdaterArtifacts:false,category:current.bundle.category,
        shortDescription:"PIXH independent execution harness",longDescription:"PIXH independent execution harness",
        copyright:current.bundle.copyright,license:"MIT",icon:[],resources:platformResources(row.platform),
        ...(row.platform==="windows"?{windows:{allowDowngrades:false,webviewInstallMode:{type:"downloadBootstrapper"},
          nsis:{installMode:"currentUser",startMenuFolder:"PIXH"}}}:{}),
        ...(row.platform==="linux"?{linux:{deb:{depends:[...current.bundle.linux.deb.depends]}}}:{}),
        ...(row.platform==="macos"?{macOS:{bundleName:"PIXH",minimumSystemVersion:current.bundle.macOS.minimumSystemVersion}}:{}),
      },
      plugins:{updater:{endpoints:[],pubkey:""}},
    };
    return {...row,config,versionIsPlaceholder:version==="0.0.0",
      expectedPackageName:fixedBrand.packageName,expectedNativeProcess:row.binary,
      helper:row.platform==="macos"?{bundleName:"PIXH Server",identifier:fixedBrand.appIdentifier,executable:"node",backgroundOnly:true}:null};
}


function lockedValidator(){
  const lock=json("package-lock.json");
  const cli=json("node_modules/@tauri-apps/cli/package.json");
  const schemaBytes=read("node_modules/@tauri-apps/cli/config.schema.json"),schema=JSON.parse(schemaBytes);
  const ajvVersion=require("ajv/package.json").version,formatsVersion=require("ajv-formats/package.json").version;
  if(cli.version!==lock.packages?.["node_modules/@tauri-apps/cli"]?.version||
    ajvVersion!==lock.packages?.["node_modules/ajv"]?.version||formatsVersion!==lock.packages?.["node_modules/ajv-formats"]?.version||
    schema.$id!=="https://schema.tauri.app/config/"+cli.version||schema.$schema!=="http://json-schema.org/draft-07/schema#")throw fail("schema-lock-mismatch");
  if(!schema.properties?.mainBinaryName?.description?.includes("rename that binary")||
    !schema.definitions?.SecurityConfig?.properties?.capabilities?.description?.includes("empty list")||
    !schema.definitions?.SecurityConfig?.properties?.capabilities?.description?.includes("all capability files"))throw fail("schema-contract-drift");
  // The locked Tauri draft-07 schema uses legacy ECMA-262 escapes
  // (for example \: in productName). Validate its actual unchanged patterns
  // with the schema's non-Unicode regex dialect rather than rewriting them.
  const ajv=new Ajv({strict:false,allErrors:true,validateFormats:true,unicodeRegExp:false});
  addFormats(ajv);
  for(const [name,validate] of [
    ["double",Number.isFinite],["uint8",n=>Number.isInteger(n)&&n>=0&&n<=255],
    ["uint32",n=>Number.isInteger(n)&&n>=0&&n<=4294967295],
    ["int32",n=>Number.isInteger(n)&&n>=-2147483648&&n<=2147483647],
    ["int64",Number.isSafeInteger],
  ])ajv.addFormat(name,{type:"number",validate});
  return {validate:ajv.compile(schema),cliVersion:cli.version,schemaSha256:hash(schemaBytes),ajvVersion,formatsVersion};
}

export function assertBlockedPixhProjection(row,validator=lockedValidator()){
  const config=row?.config;
  const expected=targets.find(target=>target.triple===row?.triple);
  if(!expected||!config||!validator.validate(config))throw fail("tauri-schema-invalid");
  // Do not accept a schema-valid extra stable permission, build command,
  // updater path, signing identity, resource or unrecognized config option.
  // Recompute the entire inactive projection and require exact equality.
  if(typeof config.version!=="string"||!(/^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/.test(config.version))||
    config.version.split(".").some(n=>Number(n)>65535)||
    !equal(row,projectionFor(expected,config.version)))throw fail("active-or-mixed-projection");
  return {platform:expected.platform,architecture:expected.architecture,target:expected.triple,targets:expected.bundles,
    packageName:row.expectedPackageName,nativeExecutable:row.expectedNativeProcess,nodePath:row.nodePath,npmPath:row.npmPath,
    resourceDestinations:Object.values(config.bundle.resources),helper:row.helper,
    configurationSha256:hash(Buffer.from(JSON.stringify(config))),schemaValidated:true,bundleActive:false,updaterConfigured:false,buildInvoked:false};
}

export function inspectPixhPackaging(plan=draft){
  const publicPlan=exactPublicPlan(plan);
  const common={schemaVersion:1,scope:"pixh-inactive-platform-packaging-projection",releaseStatus:"blocked",productName:"PIXH",
    publicRepository:"ojbkxc/PIXH",publicRepositoryVerified:false,signingConfigured:false,updaterConfigured:false,installerProduced:false,buildInvoked:false};
  if(publicPlan.status==="invalid")return {...common,configurationStatus:"invalid",projectionStatus:"not-validated",issues:publicPlan.issues};
  try{
    const rows=createBlockedPixhProjections(plan),validator=lockedValidator();
    const matrix=rows.map(row=>assertBlockedPixhProjection(row,validator));
    return {...common,configurationStatus:publicPlan.status,projectionStatus:"validated-locked-tauri-schema-inactive-preflight",issues:publicPlan.issues,
      versionStatus:plan.version?"public-input-only":"missing-placeholder-not-a-release-version",
      schema:{cliVersion:validator.cliVersion,schemaSha256:validator.schemaSha256,ajvVersion:validator.ajvVersion,formatsVersion:validator.formatsVersion},
      matrix,signingNamespace:{publicKey:"PIXH_RELEASE_UPDATER_PUBLIC_KEY",privateKey:"PIXH_RELEASE_SIGNING_PRIVATE_KEY",password:"PIXH_RELEASE_SIGNING_PRIVATE_KEY_PASSWORD",active:false},
      requiredBeforeRelease:[
        "owner-approved-version-public-keys-and-provenance","actual-separate-pixh-repository-and-feed",
        "public-mode-native-launcher-profile-port-lock-and-runtime-portability","independent-resource-stage-and-frontend-icon-assets",
        "actual-pixh-server-app-helper-plist-and-platform-install-permissions",
        "verified-entire-platform-payload-notices-and-native-dependencies",
        "dedicated-signing-updater-rollback-coexistence-installers","explicit-authorized-removal-of-public-build-block"
      ]};
  }catch(error){
    const code=/^pixh-packaging-[a-z-]{1,64}$/.test(error?.message)?error.message:"pixh-packaging-preflight-unavailable";
    return {...common,configurationStatus:publicPlan.status,projectionStatus:"invalid",issues:[...publicPlan.issues,{field:"platformProjection",status:"invalid",code}]};
  }
}

async function main(args){
  let report;
  try{
    if(!args.length)report=inspectPixhPackaging();
    else if(args.length===1&&args[0]==="--stdin"){
      let bytes=0;const chunks=[];
      for await(const chunk of process.stdin){bytes+=chunk.length;if(bytes>65536)throw fail("input-bound");chunks.push(chunk);}
      report=inspectPixhPackaging(JSON.parse(Buffer.concat(chunks).toString("utf8")));
    }else throw fail("input-arguments");
  }catch{report={schemaVersion:1,scope:"pixh-inactive-platform-packaging-projection",configurationStatus:"invalid",projectionStatus:"not-validated",releaseStatus:"blocked",
    buildInvoked:false,installerProduced:false,issues:[{field:"input",status:"invalid",code:"invalid-public-json-input"}]};}
  console.log(JSON.stringify(report,null,2));
  // A missing version/key stays a nonzero public preflight, even when the
  // inactive schema projections are useful. No exit code can unlock release.
  process.exitCode=report.configurationStatus==="ready"&&report.projectionStatus==="validated-locked-tauri-schema-inactive-preflight"?0:1;
}
if(process.argv[1]&&pathToFileURL(resolve(process.argv[1])).href===import.meta.url)await main(process.argv.slice(2));

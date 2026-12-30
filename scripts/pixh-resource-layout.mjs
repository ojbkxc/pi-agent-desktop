/** Pure future resource mapping shared by the locked Tauri schema projection
 * and actual private staging. It does not load npm dependencies or run Tauri. */
import {createHash} from "node:crypto";
export const pixhHelperIdentity=Object.freeze({bundleName:"PIXH Server",identifier:"com.ojbkxc.pixh",executable:"node",backgroundOnly:true});
export function pixhPlatformResources(platform){
  if(!["linux","windows","macos"].includes(platform))throw new Error("invalid-pixh-resource-platform");
  const prefix="resources/pixh-candidate/";
  return {
    [prefix+"server/"]:"resources/server/",
    ...(platform==="macos"?{[prefix+"PIXH Server.app/"]:"resources/PIXH Server.app/"}:{[prefix+"node/"]:"resources/node/"}),
    [prefix+"component-versions.json"]:"resources/component-versions.json",
    [prefix+"notices/"]:"resources/notices/",
  };
}
export function pixhResourceLayoutSha256(platform){
  return createHash("sha256").update(JSON.stringify({schemaVersion:1,platform,resources:pixhPlatformResources(platform),helper:platform==="macos"?pixhHelperIdentity:null})).digest("hex");
}

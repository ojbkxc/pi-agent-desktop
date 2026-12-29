#!/usr/bin/env bash
# One-time artifact-only build. No release API, no tag creation, no updater
# metadata edits. Same source/manifest/signing contract as the published tag.
set -euo pipefail
source_sha=710119e9267cbb90afb726ea377f120590b4daf2
manifest_sha=58075b5be1ca29635f0b01886c759083afff917b3a105c58b5d384f9478131af
manifest=src-tauri/resources/component-versions.json
branch=refs/heads/release/v094-arm64-backfill-stage
bundle=src-tauri/target/aarch64-apple-darwin/release/bundle
sha() { shasum -a 256 "$1" | awk '{print $1}'; }
fail() { echo "::error::ARM64 staging stopped: $1" >&2; exit 1; }
context() {
  test "${GITHUB_ACTIONS:-}" = true && test "${GITHUB_REPOSITORY:-}" = ojbkxc/pi-agent-desktop && test "${GITHUB_REF:-}" = "$branch" || fail wrong-context
  test "$(git rev-parse HEAD)" = "${GITHUB_SHA:-}" || fail wrong-checkout
}
source_check() {
  context
  git merge-base --is-ancestor "$source_sha" HEAD || fail wrong-source
  expected="$(printf '%s\n' .github/workflows/stage-v094-arm64-backfill.yml scripts/stage-v094-arm64-backfill.sh)"
  test "$(git diff --name-only "$source_sha" HEAD)" = "$expected" || fail source-drift
  test "$(sha "$manifest")" = "$manifest_sha" || fail source-component-manifest
  test "$(git show "$source_sha:$manifest" | shasum -a 256 | awk '{print $1}')" = "$manifest_sha" || fail frozen-baseline
}
host_check() {
  test "$(uname -s)" = Darwin && test "$(uname -m)" = arm64 && test "${RUNNER_ARCH:-}" = ARM64 || fail non-native-runner
  test "$(node -p 'process.arch')" = arm64 && test "$(node -p 'process.versions.node.split(".")[0]')" = 22 || fail non-native-node22
  sdk="$(xcrun --sdk macosx --show-sdk-version)"
  test "${sdk%%.*}" -eq 26 || fail wrong-sdk
  echo "Verified native Apple Silicon, Node 22 and macOS SDK $sdk"
}
manifest_check() {
  test "$(sha "$manifest")" = "$manifest_sha" || fail generated-component-manifest
  node --input-type=module -e '
    import fs from "node:fs";
    const read=p=>JSON.parse(fs.readFileSync(p,"utf8"));
    const manifest=read("src-tauri/resources/component-versions.json");
    if(read("src-tauri/pi-agent-desktop-package.json").version !== "0.9.4" ||
      manifest.appVersion !== "0.9.4" ||
      JSON.stringify(manifest.components.map(x=>[x.id,x.version])) !== JSON.stringify([["pi-agent-desktop","0.9.4"],["pi","1.10.0"],["pi-web","0.15.0"]])) process.exit(1);
  ' || fail component-version-mismatch
  git diff --exit-code "$source_sha" -- package.json package-lock.json src-tauri/Cargo.toml src-tauri/Cargo.lock "$manifest" || fail lock-or-manifest-drift
}
single_file() {
  # Local build output only; reject absent or multiple candidates.
  local dir="$1" pattern="$2" matches=()
  while IFS= read -r -d '' p; do matches+=("$p"); done < <(find "$dir" -maxdepth 1 -type f -name "$pattern" -print0)
  test "${#matches[@]}" -eq 1 || fail missing-or-ambiguous-bundle
  printf '%s' "${matches[0]}"
}
app_check() {
  local app="$1" exe short version identifier resources
  test -d "$app" || fail missing-app
  exe="$(/usr/libexec/PlistBuddy -c 'Print :CFBundleExecutable' "$app/Contents/Info.plist")"
  short="$(/usr/libexec/PlistBuddy -c 'Print :CFBundleShortVersionString' "$app/Contents/Info.plist")"
  version="$(/usr/libexec/PlistBuddy -c 'Print :CFBundleVersion' "$app/Contents/Info.plist")"
  identifier="$(/usr/libexec/PlistBuddy -c 'Print :CFBundleIdentifier' "$app/Contents/Info.plist")"
  test "$short" = 0.9.4 && test "$version" = 0.9.4 && test "$identifier" = com.abcwyc.pi-agent || fail app-identity
  test "$exe" = pi-agent-desktop || fail executable-name
  test "$(lipo -archs "$app/Contents/MacOS/$exe")" = arm64 || fail app-architecture
  resources="$app/Contents/Resources/resources"
  test "$(lipo -archs "$resources/Pi Agent Server.app/Contents/MacOS/node")" = arm64 || fail packaged-node-architecture
  test "$(sha "$resources/component-versions.json")" = "$manifest_sha" || fail packaged-component-manifest
  codesign --verify --deep --strict "$app" || fail app-signature
  sha "$app/Contents/MacOS/$exe"
}
artifact_check() {
  context
  host_check
  manifest_check
  scratch="$(mktemp -d "${RUNNER_TEMP:?}/v094-arm64-verify.XXXXXX")"
  mount=""
  cleanup() {
    local exit_code=$?
    if test -n "$mount"; then hdiutil detach "$mount" >/dev/null || exit_code=1; fi
    rm -rf "$scratch"
    exit "$exit_code"
  }
  trap cleanup EXIT
  out="$RUNNER_TEMP/v094-arm64-staged"
  mkdir "$out"
  archive="$(single_file "$bundle/macos" '*.app.tar.gz')"
  sig="$(single_file "$bundle/macos" '*.app.tar.gz.sig')"
  test "$sig" = "$archive.sig" || fail signature-pair
  dmg="$(single_file "$bundle/dmg" '*.dmg')"
  # Decode exact Tauri public signature format. Never print keys/signatures.
  node --input-type=module - "$sig" "$scratch" <<'NODE'
import fs from "node:fs";
const [sig,dir]=process.argv.slice(2);
function decode(value) {
  const text=value.trim();
  if(!/^[A-Za-z0-9+/]+={0,2}$/.test(text)) process.exit(1);
  const b=Buffer.from(text,"base64");
  if(b.toString("base64")!==text) process.exit(1);
  return b;
}
const pub=decode(process.env.TAURI_UPDATER_PUBLIC_KEY||"");
if(!/^untrusted comment:[^\r\n]+\r?\nRW[A-Za-z0-9+/=]+/.test(pub.toString("utf8"))) process.exit(1);
fs.writeFileSync(dir+"/pub",pub,{mode:0o600,flag:"wx"});
fs.writeFileSync(dir+"/sig",decode(fs.readFileSync(sig,"utf8")),{mode:0o600,flag:"wx"});
NODE
  minisign -Vm "$archive" -p "$scratch/pub" -x "$scratch/sig" -q || fail updater-signature
  mkdir "$scratch/unpack"
  tar -xzf "$archive" -C "$scratch/unpack"
  archive_exe="$(app_check "$scratch/unpack/Pi Agent.app")"
  hdiutil verify "$dmg" >/dev/null || fail dmg-integrity
  mkdir "$scratch/mount"
  hdiutil attach -readonly -nobrowse -noautoopen -mountpoint "$scratch/mount" "$dmg" >/dev/null || fail dmg-mount
  mount="$scratch/mount"
  dmg_exe="$(app_check "$mount/Pi Agent.app")"
  test "$archive_exe" = "$dmg_exe" || fail dmg-updater-executable-mismatch
  hdiutil detach "$mount" >/dev/null || fail dmg-detach
  mount=""
  prefix=Pi.Agent_0.9.4_macOS_aarch64
  cp "$archive" "$out/$prefix.app.tar.gz"
  cp "$sig" "$out/$prefix.app.tar.gz.sig"
  cp "$dmg" "$out/$prefix.dmg"
  SOURCE_SHA="$source_sha" MANIFEST_SHA="$manifest_sha" EXECUTABLE_SHA="$archive_exe" SDK_VERSION="$sdk" node --input-type=module - "$out" <<'NODE'
import fs from "node:fs";
import crypto from "node:crypto";
const dir=process.argv[2];
const artifacts=fs.readdirSync(dir).sort().map(name=>{
  const bytes=fs.readFileSync(dir+"/"+name);
  if(!bytes.length) process.exit(1);
  return {name,size:bytes.length,sha256:crypto.createHash("sha256").update(bytes).digest("hex")};
});
if(artifacts.length!==3) process.exit(1);
const receipt={schemaVersion:1,scope:"arm64-artifact-only-staging",version:"0.9.4",source:process.env.SOURCE_SHA,workflowCommit:process.env.GITHUB_SHA,runId:process.env.GITHUB_RUN_ID,runAttempt:process.env.GITHUB_RUN_ATTEMPT,architecture:"arm64",target:"aarch64-apple-darwin",sdkVersion:process.env.SDK_VERSION,componentManifestSha256:process.env.MANIFEST_SHA,appExecutableSha256:process.env.EXECUTABLE_SHA,verified:{nativeApp:true,nativeBundledNode:true,updaterMinisign:true,dmgIntegrity:true,appAdHocCodesign:true,matchingAppExecutable:true},notarizationVerified:false,published:false,artifacts};
fs.writeFileSync(dir+"/receipt.json",JSON.stringify(receipt,null,2)+"\n",{flag:"wx"});
console.log("Verified three staged ARM64 artifacts and exact source receipt; no release mutation.");
NODE
}
case "${1:-}" in
  source) source_check;;
  host) context; host_check;;
  manifest) context; manifest_check;;
  artifact) artifact_check;;
  *) fail invalid-command;;
esac

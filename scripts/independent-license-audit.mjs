import {ownedSdkResourceExpectation} from "./owned-sdk-resource-prerequisites.mjs";
/** Read-only, platform-local dependency evidence. Not a legal opinion, SBOM,
 * license classifier, installed-byte integrity check, or packaging command. */
import { createHash } from "node:crypto";
import { lstatSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createIndependentInventory } from "./independent-release-inventory.mjs";

const project = fileURLToPath(new URL("../", import.meta.url));
const cargoManifests = ["src-tauri/Cargo.toml", "src-tauri/crates/team-domain/Cargo.toml", "src-tauri/crates/team-store/Cargo.toml", "src-tauri/crates/session-history/Cargo.toml", "src-tauri/crates/session-runtime/Cargo.toml", "src-tauri/crates/independent-launcher/Cargo.toml", "src-tauri/crates/language-service/Cargo.toml", "src-tauri/crates/plugin-contract/Cargo.toml", "src-tauri/crates/plugin-package/Cargo.toml"];
const identity = /^[A-Za-z0-9_@+.-]+(?:\/[A-Za-z0-9_@+.-]+)*$/;
const version = /^[A-Za-z0-9.+-]{1,100}$/;
const licenseText = /^[A-Za-z0-9. +()_:-]{1,300}$/;
const noticeName = /^(?:licen[cs]e|notice|copying|copyright|third[-_ ]party[-_ ](?:notices|licenses))(?:$|[-_. ].*)/i;
const compare = (a, b) => a < b ? -1 : a > b ? 1 : 0;
const relativeSafe = (s) => typeof s === "string" && identity.test(s) && !s.split("/").some(p => p === "." || p === "..");
const declaration = (s) => typeof s === "string" && licenseText.test(s) ? s : null;
const digest = (b) => createHash("sha256").update(b).digest("hex");
function within(root, path) {
  if (!relativeSafe(path)) throw new Error("invalid relative path");
  const candidate = resolve(root, path);
  if (!candidate.startsWith(root + sep) || realpathSync(candidate) !== candidate) throw new Error("redirected path");
  return candidate;
}
function bytes(root, path) {
  const file = within(root, path);
  const stat = lstatSync(file);
  if (!stat.isFile() || stat.size === 0 || stat.size > 8 * 1024 * 1024) throw new Error("not a bounded regular file");
  return readFileSync(file);
}
function hashFile(root, path, capture) {
  let buffer;
  try { buffer = bytes(root, path); }
  catch { return { path, status: "missing-or-unreadable" }; }
  const result = { path, bytes: buffer.length, sha256: digest(buffer) };
  capture?.(result.sha256, buffer);
  return result;
}
function evidence(root, additional = [], capture) {
  // Only top-level conventional license/NOTICE names, and a manifest-declared
  // relative license-file. Never walk arbitrary runtime or user directories.
  const names = new Set(additional.filter(path => relativeSafe(path)
    && path.split("/").every(part => !part.startsWith(".") && part !== "node_modules")
    && (noticeName.test(path.split("/").at(-1)) || /\.(?:txt|md|rst|html|markdown)$/i.test(path))));
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    if (entry.isFile() && relativeSafe(entry.name) && noticeName.test(entry.name)) names.add(entry.name);
  }
  return [...names].sort(compare).map(name => hashFile(root, name, capture));
}
function manifestLicense(manifest) {
  const field = key => new RegExp(`^${key} = "([^"\\n\\r]+)"$`, "m").exec(manifest)?.[1];
  return { name: field("name"), version: field("version"), license: declaration(field("license")), licenseFile: field("license-file") };
}
function npmEvidence(root, lock, capture) {
  const direct = lock.packages[""];
  let installedRoot;
  try { installedRoot = realpathSync(resolve(root, "node_modules")); } catch { /* lock-only */ }
  return Object.entries(lock.packages).filter(([path]) => path).sort(([a], [b]) => compare(a, b)).map(([path, pkg]) => {
    if (!relativeSafe(path) || !path.startsWith("node_modules/") || !version.test(pkg.version)) throw new Error("invalid npm lock identity");
    const name = path.split("node_modules/").at(-1);
    const rootEntry = path === `node_modules/${name}`;
    const relationship = rootEntry && Object.hasOwn(direct.dependencies || {}, name) ? "direct-runtime"
      : rootEntry && Object.hasOwn(direct.devDependencies || {}, name) ? "direct-development"
      : rootEntry && Object.hasOwn(direct.optionalDependencies || {}, name) ? "direct-optional" : "transitive";
    const row = { packagePath: path, name, version: pkg.version, relationship, devOnly: pkg.dev === true,
      optional: pkg.optional === true, lockLicense: declaration(pkg.license), installed: "not-observed", installedLicense: null, notices: [] };
    if (!installedRoot) return row;
    try {
      const dir = within(installedRoot, path.slice("node_modules/".length));
      const meta = JSON.parse(bytes(dir, "package.json"));
      if (meta.name !== (pkg.name || name) || meta.version !== pkg.version) return { ...row, installed: "identity-mismatch" };
      const notices=evidence(dir,[typeof meta.license==="string"?/^SEE LICENSE IN (.+)$/i.exec(meta.license)?.[1]:null],capture);
      if(rootEntry&&pkg.version==="1.10.0"&&(name==="@earendil-works/pi-mcp"||name==="@earendil-works/pi-schema")){
        const packageName=name.slice("@earendil-works/".length);
        for(const pin of ownedSdkResourceExpectation.thirdPartyNotices.filter(p=>p.path.startsWith(packageName+"/"))){
          const rel=pin.path.slice(packageName.length+1),buffer=bytes(dir,rel);
          if(buffer.length!==pin.bytes||digest(buffer)!==pin.sha256)throw Error("pinned SDK notice mismatch");
          const prior=notices.find(n=>n.path===rel);
          if(prior){if(prior.bytes!==pin.bytes||prior.sha256!==pin.sha256)throw Error("pinned SDK notice mismatch");}
          else{capture?.(pin.sha256,buffer);notices.push({path:rel,bytes:pin.bytes,sha256:pin.sha256});}
        }
        notices.sort((a,b)=>compare(a.path,b.path));
      }
      return { ...row, installed: "matched-identity", installedLicense: declaration(meta.license), notices };
    } catch { return row; }
  });
}
function cargoEntries(lock) {
  return lock.split(/^\[\[package\]\]\s*$/m).slice(1).map(block => {
    const field = key => new RegExp(`^${key} = "([^"\\r\\n]+)"$`, "m").exec(block)?.[1];
    const name = field("name"), ver = field("version"), source = field("source");
    if (!relativeSafe(name) || name.includes("/") || !version.test(ver)) throw new Error("invalid crate identity");
    const dependencies = /^dependencies = \[\n([\s\S]*?)^\]/m.exec(block)?.[1] || "";
    // Cargo.lock lists ambiguous dependencies as \"name version (source)\".
    const refs = [...dependencies.matchAll(/^ "([^"\r\n]+)",?$/gm)].map(m => m[1].split(" ").slice(0, 2).join(" "));
    return { name, version: ver, source: source === "registry+https://github.com/rust-lang/crates.io-index" ? "crates.io" : source ? "other-source" : "workspace", refs };
  });
}
function cargoEvidence(root, cargoHome, capture) {
  let registryRoots = [];
  try {
    const base = realpathSync(resolve(cargoHome, "registry/src"));
    registryRoots = readdirSync(base).filter(n => /^index\.crates\.io-[a-f0-9]+$/.test(n)).sort(compare).flatMap(n => {
      try { return [within(base, n)]; } catch { return []; }
    });
  } catch { /* absent local registry */ }
  return cargoManifests.map(path => {
    const lockPath = path.replace("Cargo.toml", "Cargo.lock");
    const entries = cargoEntries(bytes(root, lockPath).toString("utf8"));
    const rootMeta = manifestLicense(bytes(root, path).toString("utf8"));
    const refs = entries.find(e => e.source === "workspace" && e.name === rootMeta.name && e.version === rootMeta.version)?.refs || [];
    const rows = entries.map(({ name, version, source }) => {
      const row = { name, version, source, relationship: name === rootMeta.name && source === "workspace" ? "root" :
        refs.includes(name) || refs.includes(`${name} ${version}`) ? "direct" : "transitive", localSource: "not-observed", license: null, notices: [] };
      if (source === "workspace") {
        const manifest = cargoManifests.find(p => {
          const meta = manifestLicense(bytes(root, p).toString("utf8"));
          return meta.name === name && meta.version === version;
        });
        if (!manifest) return row;
        const meta = manifestLicense(bytes(root, manifest).toString("utf8"));
        return { ...row, localSource: "matched-identity", license: meta.license, notices: [hashFile(root, "LICENSE", capture)] };
      }
      if (source !== "crates.io") return row;
      const matches = [];
      for (const registry of registryRoots) {
        try {
          const dir = within(registry, `${name}-${version}`);
          const meta = manifestLicense(bytes(dir, "Cargo.toml").toString("utf8"));
          if (meta.name === name && meta.version === version) matches.push({ ...row, localSource: "matched-identity", license: meta.license,
            notices: evidence(dir, [meta.licenseFile], capture) });
        } catch { /* not fetched or unreadable */ }
      }
      return matches.length === 1 ? matches[0] : matches.length > 1 ? { ...row, localSource: "ambiguous-cache" } : row;
    });
    return { path: lockPath, packages: rows };
  });
}
// Reviewed against prepare-desktop.mjs and committed notices, not a generated
// bundle manifest. Missing mappings are explicit rather than guessed at.
export const attribution = [
  { component: "pi-web and adapted desktop tree", evidence: ["LICENSE"], staging: "root-license-not-explicitly-staged", gap: "retain upstream copyright and confirm independent modifications/desktop provenance" },
  { component: "Kero palette/wash, streamdown, remend and Noto Sans Mono", evidence: ["public/THIRD_PARTY_NOTICES.txt", "public/licenses/noto-sans-mono-OFL.txt"], staging: "resources/server/public", gap: "verify correspondence to redistributed code and fonts" },
  { component: "Catppuccin file icons", evidence: ["public/icons/catppuccin/LICENSE"], staging: "resources/server/public/icons/catppuccin", gap: "verify icons and other public/native artwork provenance" },
  { component: "Opensky adapted logic and platform drivers", evidence: ["lib/desktop-control/NOTICE.md", "lib/desktop-control/platform/NOTICE.md"], staging: "notices-not-explicitly-staged", gap: "include notices in distribution; source snapshot identity still needs verification" },
  { component: "testcase-playbook", evidence: ["builtin-skills/testcase-playbook/LICENSE"], staging: "resources/server/builtin-skills", gap: "confirm all skill assets" },
  { component: "redteam optional skill", evidence: ["optional-skills/redteam/LICENSE", "optional-skills/redteam/NOTICE.md"], staging: "resources/server/optional-skills", gap: "audit referenced upstream and test material actually redistributed" },
  { component: "owned team engine", evidence: [], staging: "server compiled and traced output", gap: "confirm team-engine historical origin and retained third-party notices" },
  { component: "Node and bundled npm", evidence: [], staging: "resources/node or resources/Pi Agent Server.app", gap: "distribution runtime binary, npm package tree and bundled dependency license texts outside project lock" },
  { component: "pi SDK and dynamically staged closure", evidence: [], staging: "resources/server/node_modules", gap: "trace exact emitted bundle, complete dist copies, deduped transitive closures and native/WASM assets; lock is not payload" },
  { component: "PIXH private owned SDK queue overlay", evidence: ["scripts/fixtures/pinned-owned-queue-sdk-overlay.NOTICE"], staging: "private candidate original attribution texts; owned SDK variant not publicly authorized", gap: "MIT reference is from observed upstream reference, not verified exact Pi 1.10.0 source revision; confirm provenance and redistributed patch/dependency notices before public release" },
  { component: "desktop native binary and OS dependencies", evidence: [], staging: "platform-specific final installer", gap: "linked Rust crates, native libraries, installer and platform-specific assets require built-payload audit" },
];
export function createLicenseAudit({ root = project, cargoHome = process.env.CARGO_HOME || resolve(homedir(), ".cargo"), source = createIndependentInventory().source, capture } = {}) {
  root = realpathSync(root);
  const npm = npmEvidence(root, JSON.parse(bytes(root, "package-lock.json")), capture);
  const cargo = cargoEvidence(root, cargoHome, capture);
  return {
    schemaVersion: 1, source, platform: process.platform, architecture: process.arch,
    evidenceScope: "locked-and-platform-local-source-identities-not-payload", releaseStatus: "blocked", licenseStatus: "unverified",
    npm, cargo,
    attribution: attribution.map(row => ({ ...row, evidence: row.evidence.map(path => hashFile(root, path, capture)) })),
    stagingRecipe: ["scripts/prepare-desktop.mjs", "scripts/stage-package.mjs", "scripts/sdk-bundle.mjs", "src-tauri/tauri.conf.json"].map(path => hashFile(root, path)),
    requiredBeforeRelease: ["resolve-missing-or-mismatched-license-evidence", "review-actual-license-terms-and-distribution-obligations", "retain-attributions-in-final-platform-payload", "audit-built-payload-and-native-linked-closure", "verify-independent-brand-assets-and-rights"],
  };
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  if (process.argv.length !== 2) { console.error("License audit takes no paths or credential arguments"); process.exitCode = 1; }
  else {
    try { console.log(JSON.stringify(createLicenseAudit(), null, 2)); }
    catch { console.error("License audit could not read the expected public source manifests"); process.exitCode = 1; }
  }
}

/** The npm distributed beside the Node executable is outside package-lock.
 * Inspect only known installed runtime layout, never npm config or home files.
 * No executable is invoked. The source layout must be checked against the
 * actual prepared payload before a release; this is potential payload input. */
export function auditBundledRuntime({ executable = process.execPath, nodeVersion = process.versions.node, capture } = {}) {
  const executableDir = realpathSync(resolve(executable, ".."));
  const prefix = realpathSync(resolve(executableDir, ".."));
  const nodeNotices = [];
  // Official Node distribution layouts use root LICENSE (Unix prefix, Windows
  // executable directory). Do not claim system-wide license docs are the binary's.
  for (const [location, root] of [["executable-directory", executableDir], ["runtime-prefix", prefix]]) {
    for (const name of ["LICENSE", "LICENSE.txt"]) {
      const found = hashFile(root, name, capture);
      if (found.sha256) nodeNotices.push({ location, ...found });
    }
  }
  const candidates = [["runtime-prefix/lib/node_modules/npm", prefix, "lib/node_modules/npm"],
    ["executable-directory/node_modules/npm", executableDir, "node_modules/npm"]];
  let npmRoot, layout;
  for (const [label, root, path] of candidates) {
    try {
      const dir = within(root, path);
      const meta = JSON.parse(bytes(dir, "package.json"));
      if (meta.name !== "npm" || !version.test(meta.version) || !lstatSync(within(dir, "bin/npx-cli.js")).isFile()) continue;
      npmRoot = dir; layout = label; break;
    } catch { /* absent or redirected package */ }
  }
  const packages = [];
  const omitted = [];
  const visit = (path, depth) => {
    if (packages.length + omitted.length >= 5000 || depth > 16) throw new Error("runtime dependency audit bounds exceeded");
    let dir;
    try {
      dir = path === "." ? npmRoot : within(npmRoot, path);
      const meta = JSON.parse(bytes(dir, "package.json"));
      if (!relativeSafe(meta.name) || !version.test(meta.version)) throw new Error("invalid runtime dependency identity");
      packages.push({ packagePath: path, name: meta.name, version: meta.version, license: declaration(meta.license),
        notices: evidence(dir, [typeof meta.license === "string" ? /^SEE LICENSE IN (.+)$/i.exec(meta.license)?.[1] : null], capture) });
    } catch { omitted.push({ packagePath: path, reason: "unreadable-or-redirected-package" }); return; }
    const base = path === "." ? "node_modules" : `${path}/node_modules`;
    let children;
    try { children = readdirSync(within(npmRoot, base), { withFileTypes: true }); }
    catch { return; }
    for (const child of children.sort((a, b) => compare(a.name, b.name))) {
      if (!relativeSafe(child.name) || child.name.startsWith(".")) continue;
      if (child.name.startsWith("@") && child.isDirectory()) {
        const scope = `${base}/${child.name}`;
        try {
          for (const entry of readdirSync(within(npmRoot, scope)).sort(compare)) {
            if (relativeSafe(entry) && !entry.startsWith(".")) visit(`${scope}/${entry}`, depth + 1);
          }
        } catch { omitted.push({ packagePath: scope, reason: "unreadable-scope" }); }
      } else if (child.isDirectory() || child.isSymbolicLink()) visit(`${base}/${child.name}`, depth + 1);
    }
  };
  if (npmRoot) visit(".", 0);
  return {
    scope: "potential-runtime-source-not-built-payload", node: { version: version.test(nodeVersion) ? nodeVersion : null, notices: nodeNotices,
      status: nodeNotices.length ? "local-runtime-license-observed" : "runtime-license-not-observed" },
    npm: { layout: layout || null, packages, omitted, status: packages.length ? "local-runtime-packages-observed" : "runtime-package-tree-not-observed" },
  };
}

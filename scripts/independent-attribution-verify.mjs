import {ownedSdkResourceExpectation} from "./owned-sdk-resource-prerequisites.mjs";
/** Offline, read-only candidate artifact verifier. This proves byte integrity
 * and lock/source identity correspondence, not authenticity or license approval. */
import { createHash } from "node:crypto";
import { lstatSync, readFileSync, readdirSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { createLicenseAudit } from "./independent-license-audit.mjs";

const hash = bytes => createHash("sha256").update(bytes).digest("hex");
const sha = /^[a-f0-9]{64}$/;
const maxFile = 8 * 1024 * 1024;
const maxTotal = 64 * 1024 * 1024;
const compare = (a, b) => a < b ? -1 : a > b ? 1 : 0;
const equal = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const safeList = (value, limit = 10000) => Array.isArray(value) && value.length <= limit;
const validSource = source => source?.status === "clean" && /^[a-f0-9]{40,64}$/.test(source.commitSha) && /^[a-f0-9]{40,64}$/.test(source.treeSha);
const npmIdentity = row => [row.packagePath, row.name, row.version, row.relationship, row.devOnly, row.optional, row.lockLicense];
const cargoIdentity = row => [row.name, row.version, row.source, row.relationship];
const attributionIdentity = row => [row.component, row.staging, row.gap, row.evidence.map(item => item.path)];

function ordinary(root, path, directory = false) {
  const candidate = resolve(root, path);
  if (!candidate.startsWith(root + sep) || realpathSync(candidate) !== candidate) throw new Error("redirected artifact entry");
  const stat = lstatSync(candidate);
  if (directory ? !stat.isDirectory() : !stat.isFile() || stat.size <= 0 || stat.size > maxFile) throw new Error("invalid artifact entry");
  return candidate;
}
function read(root, path) { return readFileSync(ordinary(root, path)); }
const rejected = (code) => ({ schemaVersion: 1, artifactStatus: "invalid", releaseStatus: "blocked", licenseStatus: "unverified", code });

export function verifyIndependentAttribution({ directory, expectedAudit = createLicenseAudit() } = {}) {
  try {
    // The only allowed disk reads are the manifest and exact hash-named regular
    // files, after checking the extracted directory is not itself a redirect.
    const root = resolve(directory);
    if (realpathSync(root) !== root || !lstatSync(root).isDirectory()) return rejected("invalid-artifact-root");
    if (!equal(readdirSync(root).sort(compare), ["manifest.json", "texts"])) return rejected("unexpected-root-entries");
    const manifestBytes = read(root, "manifest.json");
    const manifest = JSON.parse(manifestBytes);
    if (manifest.schemaVersion !== 1 || manifest.scope !== "candidate-original-attribution-texts-not-built-payload"
      || manifest.releaseStatus !== "blocked" || manifest.licenseStatus !== "unverified") return rejected("invalid-candidate-scope");
    const audit = manifest.sourceAudit;
    if (!audit || audit.schemaVersion !== 1 || audit.releaseStatus !== "blocked" || audit.licenseStatus !== "unverified"
      || !validSource(audit.source) || !validSource(expectedAudit.source)
      || !equal(audit.source, expectedAudit.source)) return rejected("source-anchor-mismatch");
    if (!safeList(audit.npm) || !safeList(audit.cargo) || !safeList(audit.attribution)
      || !equal(audit.npm.map(npmIdentity), expectedAudit.npm.map(npmIdentity))
      || !equal(audit.cargo.map(group => [group.path, group.packages.map(cargoIdentity)]), expectedAudit.cargo.map(group => [group.path, group.packages.map(cargoIdentity)]))
      || !equal(audit.attribution.map(attributionIdentity), expectedAudit.attribution.map(attributionIdentity))
      || !equal(audit.stagingRecipe, expectedAudit.stagingRecipe)) return rejected("source-inventory-mismatch");
    // Bind required SDK package-root notices to the committed lock identity,
    // even when the reader does not have the installed npm tree.
    for(const pin of ownedSdkResourceExpectation.thirdPartyNotices){
      const first=pin.path.indexOf("/"),name="@earendil-works/"+pin.path.slice(0,first),path=pin.path.slice(first+1),packagePath="node_modules/"+name;
      if(!expectedAudit.npm.some(row=>row.packagePath===packagePath&&row.name===name&&row.version==="1.10.0"))continue;
      const row=audit.npm.find(row=>row.packagePath===packagePath&&row.name===name&&row.version==="1.10.0");
      const refs=Array.isArray(row?.notices)?row.notices.filter(ref=>ref?.path===path):[];
      if(row?.installed!=="matched-identity"||refs.length!==1||refs[0].bytes!==pin.bytes||refs[0].sha256!==pin.sha256||Object.keys(refs[0]).sort(compare).join(",")!=="bytes,path,sha256")return rejected("pinned-sdk-notice-reference");
    }
    // Source notices are committed and must match the actual checkout, not just
    // the hashes declared by an untrusted artifact manifest.
    if (!equal(audit.attribution.map(row => row.evidence), expectedAudit.attribution.map(row => row.evidence))) return rejected("source-notice-mismatch");
    const runtime = manifest.runtime;
    if (runtime?.scope !== "potential-runtime-source-not-built-payload" || !safeList(runtime.npm?.packages) || !safeList(runtime.node?.notices)
      || !safeList(runtime.npm?.omitted) || !safeList(manifest.files)) return rejected("invalid-runtime-evidence");
    const groups = [
      ...audit.attribution.map(x => x.evidence), ...audit.npm.map(x => x.notices),
      ...audit.cargo.flatMap(x => x.packages.map(p => p.notices)), runtime.node.notices,
      ...runtime.npm.packages.map(x => x.notices),
    ];
    const expected = new Map();
    let missingRefs = 0;
    for (const group of groups) {
      if (!safeList(group, 1000)) return rejected("invalid-notice-references");
      for (const ref of group) {
        if (ref?.status === "missing-or-unreadable" && ref.sha256 === undefined) { missingRefs++; continue; }
        if (!sha.test(ref?.sha256) || !Number.isSafeInteger(ref.bytes) || ref.bytes <= 0 || ref.bytes > maxFile
          || expected.has(ref.sha256) && expected.get(ref.sha256) !== ref.bytes) return rejected("invalid-notice-reference");
        expected.set(ref.sha256, ref.bytes);
        if (expected.size > 10000) return rejected("too-many-references");
      }
    }
    const hashes = [...expected.keys()].sort(compare);
    const wanted = hashes.map(sha256 => ({ path: `texts/${sha256}.txt`, sha256, bytes: expected.get(sha256) }));
    if (!equal(manifest.files, wanted)) return rejected("missing-duplicate-or-extra-file-record");
    const totalBytes = wanted.reduce((n, file) => n + file.bytes, 0);
    if (totalBytes > maxTotal) return rejected("artifact-too-large");
    const textDir = ordinary(root, "texts", true);
    if (!equal(readdirSync(textDir).sort(compare), hashes.map(h => `${h}.txt`))) return rejected("unexpected-text-entries");
    for (const file of wanted) {
      const bytes = read(root, file.path);
      if (bytes.length !== file.bytes || hash(bytes) !== file.sha256) return rejected("text-integrity-mismatch");
    }
    return { schemaVersion: 1, artifactStatus: "verified-source-candidate", releaseStatus: "blocked", licenseStatus: "unverified",
      source: expectedAudit.source, manifestSha256: hash(manifestBytes), textFiles: wanted.length, totalBytes, missingRefs,
      nodeLicenseObserved: runtime.node.status === "local-runtime-license-observed" && runtime.node.notices.length > 0,
      runtimeNpmPackages: runtime.npm.packages.length };
  } catch { return rejected("unreadable-or-malformed-artifact"); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const args = process.argv.slice(2);
  // Extracted candidate artifacts only. A local caller may choose a directory
  // within the system temp directory; CI uses its fixed isolated readback path.
  let directory;
  try {
    if (args.length === 0 && process.env.GITHUB_ACTIONS === "true" && process.env.RUNNER_TEMP) directory = resolve(process.env.RUNNER_TEMP, "independent-attribution-readback");
    else if (args.length === 1) {
      const temp = realpathSync(tmpdir());
      const path = resolve(args[0]);
      if (path.startsWith(temp + sep) && realpathSync(path) === path) directory = path;
    }
  } catch { /* invalid explicit directory */ }
  const result = directory ? verifyIndependentAttribution({ directory }) : rejected("expected-isolated-extracted-candidate-directory");
  console.log(JSON.stringify(result));
  process.exitCode = result.artifactStatus === "verified-source-candidate" ? 0 : 1;
}

/** Stage original attribution texts in a new evidence directory only. Never
 * modifies prepare-desktop, stable resources, Tauri config, or packages the app. */
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve, join } from "node:path";
import { pathToFileURL } from "node:url";
import { candidateRun } from "./independent-candidate-evidence.mjs";
import { createLicenseAudit, auditBundledRuntime } from "./independent-license-audit.mjs";

const digest = bytes => createHash("sha256").update(bytes).digest("hex");
const compare = (a, b) => a < b ? -1 : a > b ? 1 : 0;
const maximumTotalBytes = 64 * 1024 * 1024;
export function stageIndependentAttribution({ destination, auditOptions, runtimeOptions } = {}) {
  const texts = new Map();
  let total = 0, overflow = false;
  function capture(hash, bytes) {
    if (texts.has(hash)) return;
    if (!/^[a-f0-9]{64}$/.test(hash) || digest(bytes) !== hash || total + bytes.length > maximumTotalBytes) {
      overflow = true; return;
    }
    texts.set(hash, Buffer.from(bytes)); total += bytes.length;
  }
  const sourceAudit = createLicenseAudit({ ...auditOptions, capture });
  const runtime = auditBundledRuntime({ ...runtimeOptions, capture });
  const refs = [
    ...sourceAudit.attribution.flatMap(x => x.evidence),
    ...sourceAudit.npm.flatMap(x => x.notices),
    ...sourceAudit.cargo.flatMap(x => x.packages.flatMap(p => p.notices)),
    ...runtime.node.notices,
    ...runtime.npm.packages.flatMap(x => x.notices),
  ].filter(x => x.sha256);
  if (overflow || refs.some(ref => !texts.has(ref.sha256) || texts.get(ref.sha256).length !== ref.bytes)) throw new Error("Attribution capture incomplete");
  // Only referenced actual documents, no orphan capture from unreadable packages.
  const hashes = [...new Set(refs.map(x => x.sha256))].sort(compare);
  const manifest = { schemaVersion: 1, candidateRun: candidateRun(), sourceAudit, runtime,
    scope: "candidate-original-attribution-texts-not-built-payload", licenseStatus: "unverified", releaseStatus: "blocked",
    files: hashes.map(hash => ({ path: `texts/${hash}.txt`, sha256: hash, bytes: texts.get(hash).length })),
    requiredBeforeRelease: ["verify-final-platform-payload-vs-source-and-attributions", "retain-applicable-original-notices-in-installer", "review-runtime-and-native-linked-licenses", "resolve-missing-and-ambiguous-evidence", "owner-approved-brand-and-independent-signing"],
  };
  // Exclusive new directory; no overwrite or recursive deletion of existing data.
  mkdirSync(destination);
  mkdirSync(join(destination, "texts"));
  for (const { path, sha256 } of manifest.files) {
    writeFileSync(join(destination, path), texts.get(sha256), { flag: "wx" });
    if (digest(readFileSync(join(destination, path))) !== sha256) throw new Error("Attribution copy mismatch");
  }
  writeFileSync(join(destination, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`, { flag: "wx" });
  return manifest;
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  if (process.argv.length !== 2) { console.error("Attribution stage accepts no paths or credentials"); process.exitCode = 1; }
  else {
    try {
      // Fresh private local parent, or fixed isolated CI artifact destination.
      const parent = process.env.GITHUB_ACTIONS === "true" && process.env.RUNNER_TEMP
        ? process.env.RUNNER_TEMP : mkdtempSync(join(tmpdir(), "independent-attribution-"));
      const destination = join(parent, "independent-attribution-candidate");
      const result = stageIndependentAttribution({ destination });
      // Rebuild the attribution candidate from the same fixed sources in an
      // independent temporary directory; compare exact manifest bytes. Each
      // staged text was itself SHA-256 readback checked by the stage function.
      const replayParent = mkdtempSync(join(parent, "attribution-reproduction-"));
      try {
        const replica = join(replayParent, "candidate");
        stageIndependentAttribution({ destination: replica });
        if (!readFileSync(join(destination, "manifest.json")).equals(readFileSync(join(replica, "manifest.json")))) {
          throw new Error("Attribution candidate is not reproducible");
        }
      } finally { rmSync(replayParent, { recursive: true, force: true }); }
      console.log(JSON.stringify({ reproducibleCandidate: true, manifestSha256: digest(readFileSync(join(destination, "manifest.json"))), scope: result.scope, files: result.files.length, licenseStatus: result.licenseStatus,
        releaseStatus: result.releaseStatus, nodeLicense: result.runtime.node.status, npmRuntimePackages: result.runtime.npm.packages.length }));
    } catch { console.error("Attribution stage failed (no existing destination was overwritten)"); process.exitCode = 1; }
  }
}

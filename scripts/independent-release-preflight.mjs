import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const fields = [
  "productName", "appIdentifier", "packageName", "binaryName",
  "repository", "updateFeed", "version", "tagPrefix",
  "updaterPublicKey", "stableUpdaterPublicKey",
];
const readJson = (path) => JSON.parse(readFileSync(new URL(`../${path}`, import.meta.url), "utf8"));
const stableConfig = readJson("src-tauri/tauri.conf.json");
const stablePackage = readJson("src-tauri/pi-agent-desktop-package.json");
const stableWebPackage = readJson("package.json");
const devConfig = readJson("src-tauri/tauri.independent.dev.conf.json");
const stableFeed = stableConfig.plugins.updater.endpoints[0];
const stableRepository = new URL(stableFeed).pathname.split("/").slice(1, 3).join("/").toLowerCase();
const stableRepositories = new Set(["ojbkxc/pi-agent-desktop", stableRepository]);

function canonicalBase64(text) {
  if (typeof text !== "string" || !text.length || text.length > 4096 || text.length % 4 ||
      !/^[A-Za-z0-9+/]+={0,2}$/.test(text)) return null;
  const bytes = Buffer.from(text, "base64");
  return bytes.toString("base64") === text ? bytes : null;
}

/** Tauri embeds base64 of a two-line Minisign public key, not a secret key.
 * Only accept Ed25519 public packets: 2-byte algorithm, 8-byte key id, 32-byte key.
 * Compare packet identity, not untrusted comments or wrapper formatting.
 */
function publicPacket(value) {
  const outer = canonicalBase64(value);
  if (!outer) return null;
  const lines = outer.toString("utf8").trimEnd().split(/\r?\n/);
  if (lines.length !== 2 || !/^untrusted comment: [\x20-\x7e]+$/.test(lines[0])) return null;
  const packet = canonicalBase64(lines[1]);
  return packet?.length === 42 && packet.subarray(0, 2).equals(Buffer.from("Ed")) ? packet : null;
}

const normalized = (value) => value.normalize("NFKC").toLowerCase().replace(/[\s._-]+/g, "");
const safeSlug = (value) => /^[a-z][a-z0-9-]{1,62}$/.test(value)
  && !/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/.test(value);

/**
 * Offline public-material-only preflight. No environment secrets, network,
 * signing operations, writes, or release action. Output only field/status
 * codes; never echo any supplied key, URL, path, or secret-shaped input.
 */
export function inspectIndependentRelease(plan = {}) {
  const issues = [];
  const values = Object.create(null);
  const issue = (field, status, code) => issues.push({ field, status, code });
  if (plan === null || typeof plan !== "object" || Array.isArray(plan)) {
    issue("input", "invalid", "expected-public-config-object");
    plan = {};
  }
  if (Object.keys(plan).some((field) => !fields.includes(field))) {
    issue("input", "invalid", "unexpected-fields");
  }
  for (const field of fields) {
    // A checked-in stable public key can be used, but never a signing env var.
    const supplied = plan[field] ?? (field === "stableUpdaterPublicKey" ? stableConfig.plugins.updater.pubkey : undefined);
    if (supplied === undefined || supplied === null || supplied === "") {
      issue(field, "missing", "required-public-value");
    } else if (typeof supplied !== "string" || supplied !== supplied.trim() || !supplied || supplied.length > 4096) {
      issue(field, "invalid", "invalid-string");
    } else {
      values[field] = supplied;
    }
  }
  const check = (field, valid, code) => {
    if (values[field] !== undefined && !valid(values[field])) issue(field, "invalid", code);
  };

  const productNames = ["Pi Agent", "Pi Agent Independent (Development)", stableConfig.productName, devConfig.productName].map(normalized);
  check("productName", (name) => name.length <= 64 && !/[<>:"/\\|?*\p{Cc}\p{Cf}]/u.test(name)
    && !/[. ]$/.test(name) && !!normalized(name) && !productNames.includes(normalized(name))
    && !/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(name), "product-name-conflict-or-invalid");
  check("appIdentifier", (id) => /^(?:[a-z][a-z0-9-]*\.){2,}[a-z][a-z0-9-]*$/.test(id) &&
    id.length <= 128 && !["com.abcwyc.pi-agent", stableConfig.identifier, devConfig.identifier].includes(id) && !id.endsWith("-dev"),
  "app-identifier-conflict-or-invalid");
  const stableNames = ["pi-agent-desktop", stablePackage.name, stableWebPackage.name, "pi-agent"].map(normalized);
  for (const field of ["packageName", "binaryName"]) {
    check(field, (name) => safeSlug(name) && !stableNames.includes(normalized(name)), "name-conflict-or-invalid");
  }
  check("repository", (repository) => /^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9][A-Za-z0-9_.-]{0,99}$/.test(repository)
    && !repository.endsWith(".") && !repository.endsWith(".git") && !stableRepositories.has(repository.toLowerCase()),
  "repository-conflict-or-invalid");
  check("updateFeed", (feed) => {
    const match = /^https:\/\/github\.com\/([A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9][A-Za-z0-9_.-]{0,99})\/releases\/latest\/download\/latest\.json$/.exec(feed);
    if (!match || stableRepositories.has(match[1].toLowerCase()) || feed === stableFeed) return false;
    return values.repository === undefined || match[1] === values.repository;
  }, "not-dedicated-github-feed");
  check("version", (version) => /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/.test(version)
    && version.split(".").every((part) => Number(part) <= 65535), "expected-platform-release-semver");
  check("tagPrefix", (prefix) => /^[a-z][a-z0-9-]{1,31}-v$/.test(prefix) && !prefix.startsWith("v"), "tag-namespace-conflicts-with-stable-v");
  const stablePacket = publicPacket(values.stableUpdaterPublicKey);
  const independentPacket = publicPacket(values.updaterPublicKey);
  check("stableUpdaterPublicKey", () => !!stablePacket, "invalid-minisign-public-key");
  check("updaterPublicKey", () => !!independentPacket, "invalid-minisign-public-key");
  const pinnedStable = publicPacket(stableConfig.plugins.updater.pubkey);
  if (stablePacket && pinnedStable && !stablePacket.equals(pinnedStable)) {
    issue("stableUpdaterPublicKey", "invalid", "stable-public-key-mismatch");
  }
  if (stablePacket && independentPacket && (
    stablePacket.subarray(2, 10).equals(independentPacket.subarray(2, 10)) ||
    stablePacket.subarray(10).equals(independentPacket.subarray(10))
  )) {
    issue("updaterPublicKey", "invalid", "signing-identity-conflicts-with-stable");
  }
  const configurationStatus = issues.some(({ status }) => status === "invalid") ? "invalid"
    : issues.length ? "missing" : "ready";
  return {
    configurationStatus,
    // "ready" means structurally valid input only. This preflight cannot prove
    // repository ownership, existence, trusted provenance or platform safety.
    releaseStatus: "blocked",
    issues,
    requiredBeforeRelease: [
      "owner-approved-final-identities-and-public-key-provenance",
      "verified-independent-feed-and-signing",
      "platform-coexistence-and-upgrade-rollback",
      "packaged-runtime-storage-and-updater-cross-feed-verification",
      "explicit-authorization-to-remove-packaging-block",
    ],
  };
}

async function main(args) {
  let report;
  if (args.length === 0) report = inspectIndependentRelease();
  else if (args.length === 1 && args[0] === "--stdin") {
    try {
      let size = 0;
      const chunks = [];
      for await (const chunk of process.stdin) {
        size += chunk.length;
        if (size > 64 * 1024) throw new Error("input too large");
        chunks.push(chunk);
      }
      report = inspectIndependentRelease(JSON.parse(Buffer.concat(chunks).toString("utf8")));
    } catch {
      // JSON.parse messages may contain raw input (including accidental secret
      // material). Never include them in a preflight result or CI log.
      report = { ...inspectIndependentRelease(), configurationStatus: "invalid", issues: [
        { field: "input", status: "invalid", code: "invalid-public-json" },
      ] };
    }
  } else {
    report = { ...inspectIndependentRelease(), configurationStatus: "invalid", issues: [
      { field: "input", status: "invalid", code: "only-public-json-stdin-supported" },
    ] };
  }
  console.log(JSON.stringify(report, null, 2));
  // Configuration-only success; packaging remains blocked regardless.
  process.exitCode = report.configurationStatus === "ready" ? 0 : 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  await main(process.argv.slice(2));
}

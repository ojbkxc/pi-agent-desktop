/** Server-only reader for a deliberately isolated migration staging directory.
 * Fixed leaf names only; no home/default/team lookup or writes.
 */
import { createHash } from "node:crypto";
import { constants, type BigIntStats } from "node:fs";
import { lstat, open, opendir, realpath } from "node:fs/promises";
import { basename, isAbsolute, join, resolve } from "node:path";

export const MIGRATION_STAGING_ROOT_NAME = "pi-team-migration-staging-v1";
export const STAGED_MIGRATION_FILES = ["manifest.json", "manifest.sig", "metadata.json", "projection.json", "freeze.json"] as const;
export type StagedMigrationFile = typeof STAGED_MIGRATION_FILES[number];

const FILE_LIMITS: Record<StagedMigrationFile, number> = {
  "manifest.json": 64 * 1024,
  "manifest.sig": 64,
  "metadata.json": 4 * 1024 * 1024,
  "projection.json": 4 * 1024 * 1024,
  "freeze.json": 64 * 1024,
};
const TOTAL_LIMIT = 9 * 1024 * 1024;
const isMissing = (error: unknown) => (error as NodeJS.ErrnoException).code === "ENOENT";

export class StagedEvidenceError extends Error {
  constructor(public readonly code: string) {
    super(code);
    this.name = "StagedEvidenceError";
  }
}
function reject(code: string): never { throw new StagedEvidenceError(code); }
function stamp(stat: BigIntStats): string {
  return [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs, stat.mode, stat.nlink].join(":");
}
async function directoryStamp(path: string): Promise<string> {
  const value = await lstat(path, { bigint: true });
  if (!value.isDirectory() || value.isSymbolicLink() || await realpath(path) !== path) reject("invalid_staging_location");
  return stamp(value);
}
async function inventory(path: string): Promise<void> {
  const names = new Set<string>();
  const directory = await opendir(path);
  for await (const entry of directory) {
    if (names.size >= STAGED_MIGRATION_FILES.length
      || !(STAGED_MIGRATION_FILES as readonly string[]).includes(entry.name) || names.has(entry.name)) reject("bundle_inventory_mismatch");
    names.add(entry.name);
  }
  if (!names.has("manifest.sig")) reject("missing_signature");
  if (!names.has("freeze.json")) reject("missing_freeze_evidence");
  if (names.size !== STAGED_MIGRATION_FILES.length) reject("bundle_inventory_mismatch");
}

/** The only filesystem reader used by the dry-run. Exported separately for
 * deterministic fault-injection tests (mutations happen outside this class).
 * The constructor is private; caller supplies explicit canonical staging root. */
export class StagedMigrationEvidenceReader {
  private readonly files = new Map<StagedMigrationFile, { stamp: string; sha256: string }>();
  private bytes = 0;
  private constructor(
    private readonly root: string,
    private readonly bundle: string,
    private readonly rootStamp: string,
    private readonly bundleStamp: string,
  ) {}

  static async open(root: string, bundleName: string): Promise<StagedMigrationEvidenceReader> {
    if (typeof root !== "string" || !isAbsolute(root) || resolve(root) !== root || basename(root) !== MIGRATION_STAGING_ROOT_NAME
      || typeof bundleName !== "string" || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/u.test(bundleName)) {
      return reject("invalid_staging_location");
    }
    const bundle = join(root, bundleName);
    const rootStamp = await directoryStamp(root);
    const bundleStamp = await directoryStamp(bundle);
    await inventory(bundle);
    return new StagedMigrationEvidenceReader(root, bundle, rootStamp, bundleStamp);
  }

  private async verifyDirectories(): Promise<void> {
    if (await directoryStamp(this.root) !== this.rootStamp || await directoryStamp(this.bundle) !== this.bundleStamp) {
      reject("staging_changed");
    }
  }

  async read(name: StagedMigrationFile): Promise<Buffer> {
    if (!(STAGED_MIGRATION_FILES as readonly string[]).includes(name) || this.files.has(name)) return reject("bundle_inventory_mismatch");
    await this.verifyDirectories();
    const path = join(this.bundle, name);
    let before: BigIntStats;
    try { before = await lstat(path, { bigint: true }); }
    catch (error) {
      if (isMissing(error)) return reject(name === "manifest.sig" ? "missing_signature" : name === "freeze.json" ? "missing_freeze_evidence" : "staging_changed");
      throw error;
    }
    if (!before.isFile() || before.isSymbolicLink() || before.nlink !== BigInt(1)) return reject("unsafe_link_or_file");
    if (before.size > BigInt(FILE_LIMITS[name]) || this.bytes + Number(before.size) > TOTAL_LIMIT) return reject("bundle_limit_exceeded");
    const handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    try {
      const opened = await handle.stat({ bigint: true });
      if (!opened.isFile() || opened.nlink !== BigInt(1) || stamp(opened) !== stamp(before)) return reject("staging_changed");
      const out = Buffer.alloc(Number(opened.size));
      let offset = 0;
      while (offset < out.length) {
        const { bytesRead } = await handle.read(out, offset, out.length - offset, offset);
        if (!bytesRead) return reject("staging_changed");
        offset += bytesRead;
      }
      if (stamp(await handle.stat({ bigint: true })) !== stamp(opened)) return reject("staging_changed");
      await this.verifyDirectories();
      this.files.set(name, { stamp: stamp(opened), sha256: createHash("sha256").update(out).digest("hex") });
      this.bytes += out.length;
      return out;
    } finally { await handle.close(); }
  }

  /** Final metadata check: detects ordinary concurrent replacements/edits,
   * never promises a filesystem transaction or adversarial kernel isolation. */
  async verify(): Promise<void> {
    await this.verifyDirectories();
    await inventory(this.bundle);
    if (this.files.size !== STAGED_MIGRATION_FILES.length) reject("bundle_inventory_mismatch");
    for (const [name, previous] of this.files) {
      let stat: BigIntStats;
      try { stat = await lstat(join(this.bundle, name), { bigint: true }); }
      catch { return reject("staging_changed"); }
      if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== BigInt(1) || stamp(stat) !== previous.stamp) reject("staging_changed");
      // Check actual bytes again too: coarse timestamp resolution must not
      // allow a same-size replacement to masquerade as stable metadata.
      await this.verifyDirectories();
      const handle = await open(join(this.bundle, name), constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
      try {
        if (stamp(await handle.stat({ bigint: true })) !== previous.stamp) reject("staging_changed");
        const out = Buffer.alloc(Number(stat.size));
        let offset = 0;
        while (offset < out.length) {
          const { bytesRead } = await handle.read(out, offset, out.length - offset, offset);
          if (!bytesRead) reject("staging_changed");
          offset += bytesRead;
        }
        if (stamp(await handle.stat({ bigint: true })) !== previous.stamp
          || createHash("sha256").update(out).digest("hex") !== previous.sha256) reject("staging_changed");
      } finally { await handle.close(); }
    }
    // A previously rehashed file could change while a later one is being
    // checked. Repeat entry stamps once after the complete byte pass.
    for (const [name, previous] of this.files) {
      let stat: BigIntStats;
      try { stat = await lstat(join(this.bundle, name), { bigint: true }); }
      catch { return reject("staging_changed"); }
      if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== BigInt(1) || stamp(stat) !== previous.stamp) reject("staging_changed");
    }
    await this.verifyDirectories();
  }
}

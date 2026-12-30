import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const readText = async (...args) => (await readFile(...args)).replace(/\r\n/g, "\n");

const root = dirname(dirname(fileURLToPath(import.meta.url)));

const componentUpdates = await readText(
  join(root, ".github", "workflows", "component-updates.yml"),
  "utf8",
);

test("component updates run on a schedule and can still be started by hand", () => {
  // A nightly schedule is the only trigger that survives the upstream
  // repository disappearing; workflow_dispatch stays for a manual retry.
  assert.match(componentUpdates, /on:[\s\S]*?\n\s*schedule:/);
  assert.match(componentUpdates, /- cron:/);
  assert.match(componentUpdates, /on:[\s\S]*?\n\s*workflow_dispatch:/);
  // Dispatching release.yml from the sync needs `actions: write`.
  assert.match(componentUpdates, /actions: write/);
  assert.match(componentUpdates, /contents: write/);
  assert.match(componentUpdates, /pull-requests: write/);
  assert.match(componentUpdates, /issues: write/);
  assert.doesNotMatch(componentUpdates, /codex\/component-updates/);
});

test("the boundary is classified before the merge, not after", () => {
  // Once a merge commit exists the incoming changeset can no longer be
  // recovered with a plain diff, so ordering here is load-bearing.
  const classifyAt = componentUpdates.indexOf("fork-ownership.mjs classify");
  const mergeAt = componentUpdates.indexOf("git merge --no-edit --no-ff");
  assert.ok(classifyAt > -1, "sync must classify the upstream changeset");
  assert.ok(mergeAt > -1, "sync must still merge the upstream tag");
  assert.ok(classifyAt < mergeAt, "classification must run before the merge");
});

test("a verified direct sync is gated on the fork boundary, and only then releases", () => {
  // A clean merge into a fork-modified file can be a silent semantic conflict,
  // so only a no-overlap sync may reach a signed release without review. The
  // no-overlap path now both pushes main and dispatches the release; the
  // review path must do neither automatically.
  assert.match(
    componentUpdates,
    /steps\.boundary\.outputs\.review_required != 'true'[\s\S]{0,400}git push origin HEAD:main/,
  );
  assert.match(
    componentUpdates,
    /git push origin HEAD:main[\s\S]{0,400}gh workflow run release\.yml/,
  );
  const reviewStep = componentUpdates.slice(componentUpdates.indexOf("Open a review PR"));
  assert.match(reviewStep, /steps\.boundary\.outputs\.review_required == 'true'/);
  assert.match(reviewStep, /gh pr create/);
  // The review path holds for a human; it must never auto-dispatch a release.
  assert.doesNotMatch(reviewStep, /gh workflow run release\.yml/);
});

test("the desktop version bump resolves this repository, not a hardcoded upstream", async () => {
  // The bump used to run on a hardcoded abcwyc/pi-agent-desktop, so if that
  // upstream repository ever disappears the sync dies before it can pick a
  // version. It must resolve the repository publishing this release instead.
  const bump = await readText(
    join(root, "scripts", "bump-pi-agent-desktop-version.mjs"),
    "utf8",
  );
  assert.match(bump, /desktopRepository\(\)/);
  assert.doesNotMatch(bump, /abcwyc\/pi-agent-desktop/);
});

test("the lockfile is never left with an unrunnable git+ssh dependency", async () => {
  // `npm install` can rewrite a git dependency's resolved URL to
  // git+ssh://git@github.com/..., which no CI runner — and no contributor
  // without an SSH key — can clone. The committed lock must stay installable,
  // and the sync must normalize after every install.
  const lock = await readText(join(root, "package-lock.json"), "utf8");
  assert.doesNotMatch(
    lock,
    /git\+ssh:\/\/git@github\.com\//,
    "npm rewrote a git dependency to git+ssh://; run node scripts/normalize-lock-git-urls.mjs",
  );
  assert.match(componentUpdates, /node scripts\/normalize-lock-git-urls\.mjs/);
});

test("the lockfile does not pin third-party npmmirror tarball URLs", async () => {
  // npm 12 defaults allow-remote=none and replace-registry-host=npmjs, so
  // registry.npmmirror.com entries fail `npm ci` with EALLOWREMOTE.
  const lock = await readText(join(root, "package-lock.json"), "utf8");
  assert.doesNotMatch(
    lock,
    /https:\/\/registry\.npmmirror\.com\//,
    "package-lock.json pins registry.npmmirror.com URLs; rewrite them to https://registry.npmjs.org/",
  );
});

test("normalizeLockGitUrls rewrites only the git+ssh GitHub form", async () => {
  const { normalizeLockGitUrls } = await import("./normalize-lock-git-urls.mjs");
  const input = [
    '"resolved": "git+ssh://git@github.com/ojbkxc/pi-team.git#abc"',
    '"resolved": "git+https://github.com/ojbkxc/lsp-mcp.git#def"',
    '"resolved": "https://registry.npmjs.org/foo/-/foo-1.0.0.tgz"',
  ].join("\n");
  const output = normalizeLockGitUrls(input);
  assert.doesNotMatch(output, /git\+ssh:/);
  assert.match(output, /git\+https:\/\/github\.com\/ojbkxc\/pi-team\.git#abc/);
  assert.match(output, /git\+https:\/\/github\.com\/ojbkxc\/lsp-mcp\.git#def/);
  // A plain registry tarball URL is untouched.
  assert.match(output, /https:\/\/registry\.npmjs\.org\/foo\/-\/foo-1\.0\.0\.tgz/);
});

test("the signed release workflow is manual-only", async () => {
  const release = await readText(join(root, ".github", "workflows", "release.yml"), "utf8");
  assert.match(release, /on:\s*\n\s*workflow_dispatch:/);
  assert.doesNotMatch(release, /\bpush:/);
});

test("the same-version overwrite re-release is opt-in at dispatch time, not a default", async () => {
  // 普通发版不设 PI_OVERWRITE_RELEASE：release.yml 里不能写死 "1"，否则 verify 的
  // 「必须比最新 Release 新」闸门永久失效。同号覆盖重发要靠手动 dispatch 时显式设
  // PI_OVERWRITE_RELEASE=1；verify 仍要认得这个开关（另一侧不能删）。
  const release = await readText(join(root, ".github", "workflows", "release.yml"), "utf8");
  assert.doesNotMatch(
    release,
    /PI_OVERWRITE_RELEASE/,
    "release.yml must not hardcode the overwrite flag; set it on a manual dispatch instead",
  );
  const verify = await readText(join(root, "scripts", "verify-release-components.mjs"), "utf8");
  assert.match(verify, /PI_OVERWRITE_RELEASE === "1"/, "verify must honor the flag when a re-release opts in");
  // 默认路径不能松：未设开关时同号仍然报错（普通发版 tag 已存在，tauri-action 会 already_exists）。
  assert.match(verify, /!overwriteRelease\s*\n\s*&& remote\["pi-agent-desktop"\]/);
});

test("the merge gate covers tests, types, lint and a real build", () => {
  assert.match(componentUpdates, /npm test/);
  assert.match(componentUpdates, /tsc --noEmit/);
  assert.match(componentUpdates, /npm run lint/);
  assert.match(componentUpdates, /PI_WEB_DESKTOP_BUILD=1 node_modules\/\.bin\/next build/);
});

test("npm test covers every test directory, recursively", async () => {
  // Upstream ships components/*.test.mjs covering fork-modified files, and the
  // sync gate once ran only lib/ and scripts/, silently skipping them nightly.
  // The globs must recurse too: a flat components/*.test.mjs skips the
  // fork-owned tests under components/desktop/.
  const pkg = JSON.parse(await readText(join(root, "package.json"), "utf8"));
  assert.doesNotMatch(pkg.scripts.test, /'[^']*\.test\.mjs'/, "Windows cmd passes single quotes literally, silently running zero tests");
  for (const dir of ["app", "bin", "lib", "scripts", "components", "hooks", "relay", "relay-shell", "telemetry-server"]) {
    assert.match(
      pkg.scripts.test,
      new RegExp(`${dir}/\\*\\*/\\*\\.test\\.mjs`),
      `npm test must recurse into ${dir}/`,
    );
  }
});

test("no test file is left out of npm test", async () => {
  // Catches a test added in a directory the globs do not cover.
  const { execFileSync } = await import("node:child_process");
  const tracked = execFileSync("git", ["ls-files", "*.test.mjs"], { cwd: root, encoding: "utf8" })
    .split("\n")
    .filter(Boolean);

  const covered = tracked.filter((file) => /^(app|bin|lib|scripts|components|hooks|relay|relay-shell|telemetry-server|public)\//.test(file));
  assert.deepEqual(
    tracked.filter((file) => !covered.includes(file)),
    [],
    "a .test.mjs file lives outside app/, bin/, lib/, scripts/, components/, hooks/, relay/, relay-shell/, telemetry-server/ and public/ — extend npm test",
  );
});

test("a sync already awaiting review is skipped, not retried nightly", () => {
  // needs_update stays true while a review PR is open, so without this guard
  // the job would rebuild and collide with its own branch every night — and
  // file a failure issue each time.
  assert.match(componentUpdates, /gh pr list[\s\S]{0,160}--head "sync\/pi-web-\$PI_WEB_TAG"/);
  assert.match(componentUpdates, /awaiting_review=true/);

  const gated = componentUpdates
    .split("\n")
    .filter((line) => line.trimStart().startsWith("if: steps.releases.outputs.needs_update"));
  assert.ok(gated.length >= 3, "expected the sync/verify/publish steps to be gated");
  for (const line of gated) {
    assert.match(line, /steps\.pending\.outputs\.awaiting_review != 'true'/);
  }
});

test("a failed sync is reported instead of failing silently", () => {
  assert.match(componentUpdates, /if: failure\(\)/);
  assert.match(componentUpdates, /gh issue create/);
  assert.match(componentUpdates, /component-sync-failure/);
});

test("failure alerts do not depend on Issues being enabled", async () => {
  // This repository has Issues disabled, so the original issue-only alerts
  // failed silently and reported nothing at all. The job summary always works.
  const release = await readText(join(root, ".github", "workflows", "release.yml"), "utf8");

  for (const [name, workflow] of [["component-updates", componentUpdates], ["release", release]]) {
    assert.match(workflow, /GITHUB_STEP_SUMMARY/, `${name} must always write a job summary`);
    assert.match(
      workflow,
      /has_issues/,
      `${name} must check whether Issues are enabled before using them`,
    );
  }
});

test("the pi package list is derived, never hand-written in the workflow", () => {
  assert.match(componentUpdates, /scripts\/pi-packages\.mjs --install-spec/);
  assert.doesNotMatch(componentUpdates, /@earendil-works\/pi-coding-agent@/);
  assert.doesNotMatch(componentUpdates, /@earendil-works\/pi-tui@/);
});

test("history is never rewritten on main", () => {
  // --force-with-lease on the disposable sync branch is fine; a bare --force
  // anywhere, or any force push to main, is not.
  assert.doesNotMatch(componentUpdates, /--force(?!-with-lease)/);
  assert.doesNotMatch(componentUpdates, /push .*--force-with-lease origin HEAD:main/);
});

test("a failed release build is reported instead of failing silently", async () => {
  // Four consecutive v0.1.3 builds failed on Windows with no notification, and
  // the draft was published by hand with macOS artifacts and no manifest.
  const workflow = await readText(join(root, ".github", "workflows", "release.yml"), "utf8");

  assert.match(workflow, /if: failure\(\)/);
  assert.match(workflow, /gh issue create/);
  assert.match(workflow, /release-failure/);
  assert.match(workflow, /needs: \[build, manifest\]/);
});

test("the manifest job only publishes when every platform succeeded", async () => {
  // `needs: build` covers the whole matrix, so one failed platform keeps the
  // release a draft. Publishing a release that is missing a platform's
  // installer or its component manifest breaks updates for that platform.
  const workflow = await readText(join(root, ".github", "workflows", "release.yml"), "utf8");
  const manifestJob = workflow.slice(workflow.indexOf("\n  manifest:"), workflow.indexOf("\n  notify:"));

  assert.match(manifestJob, /needs: build/);
  assert.doesNotMatch(manifestJob, /if: (always|success\(\) \|\|)/);
  assert.match(manifestJob, /--draft=false --latest --prerelease=false/);
});

test("release workflow publishes Apple Silicon, Intel Mac, Linux x64, and Windows x64 installers", async () => {
  const workflow = await readText(
    join(root, ".github", "workflows", "release.yml"),
    "utf8",
  );

  assert.match(workflow, /workflow_dispatch:/);
  assert.match(workflow, /max-parallel: 1/);
  // macos-26 是硬要求（SDK 26 = 新交通灯几何）。曾试过「重试时退回 macos-latest」的
  // 兜底，实测无意义：池子故障时 job 是 runner_id=0 被取消，重跑就该再要 macos-26；
  // 落到 macos-latest 必被 SDK 检查打红（它只装 SDK 15）。
  assert.match(workflow, /runner: macos-26/);
  // 只查 `runner:` 行——注释里提到 macos-latest（解释为什么不能用它）是正常的。
  assert.doesNotMatch(workflow, /^\s*runner:.*macos-latest/m, "no fallback runner: it can only fail the SDK check");
  // Linking an older SDK ships the legacy traffic lights (0.7.1).
  assert.match(workflow, /--show-sdk-version\)"\n\s+echo "macOS SDK \$sdk"\n\s+test "\$\{sdk%%\.\*\}" -ge 26/);
  assert.match(workflow, /target: aarch64-apple-darwin/);
  assert.match(workflow, /runner: ubuntu-24\.04/);
  assert.match(workflow, /target: x86_64-unknown-linux-gnu/);
  assert.match(workflow, /--bundles deb/);
  assert.match(workflow, /libwebkit2gtk-4\.1-dev/);
  assert.match(workflow, /libayatana-appindicator3-dev/);
  assert.match(workflow, /runner: windows-latest/);
  assert.match(workflow, /target: x86_64-pc-windows-msvc/);
  assert.match(workflow, /--bundles nsis/);
  // Intel Macs are cross-compiled on the same macOS 26 runner with an x64 Node,
  // and the staged server's Node must match the target (an arm64 node in an
  // x86_64 app only fails at launch on an Intel Mac).
  assert.match(workflow, /target: x86_64-apple-darwin\n\s+args: --target x86_64-apple-darwin\n\s+apple_signing_identity: "-"\n\s+node_arch: x64\n\s+mac_arch: x86_64/);
  assert.match(workflow, /architecture: \$\{\{ matrix\.node_arch \}\}/);
  assert.match(workflow, /lipo -archs "src-tauri\/resources\/Pi Agent Server\.app\/Contents\/MacOS\/node"/);
  assert.match(workflow, /test "\$archs" = "\$\{\{ matrix\.mac_arch \}\}"/);
  // The Homebrew cask needs both DMGs.
  assert.match(workflow, /endswith\("_aarch64\.dmg"\)/);
  assert.match(workflow, /endswith\("_x64\.dmg"\)/);
  // Both Mac builds share a "macOS_" name segment so GitHub's by-name asset
  // list keeps them together; the Homebrew cask url follows the same names.
  assert.equal(workflow.match(/asset_name_pattern: "\[name\]_\[version\]_macOS_\[arch\]\[ext\]"/g)?.length, 2);
  assert.match(workflow, /releaseAssetNamePattern: \$\{\{ matrix\.asset_name_pattern \}\}/);
  assert.match(workflow, /update-homebrew-cask\.mjs "\$version" "\$arm_digest" "\$intel_digest"/);
  assert.doesNotMatch(workflow, /macos-15/);
  assert.match(workflow, /uploadUpdaterJson: true/);
  assert.match(workflow, /gh release edit "v\$version" --draft=false --latest --prerelease=false/);
});

test("nothing reintroduces a literal homedir() into an fs call", async () => {
  // This is what broke the Windows build for every release: @vercel/nft folds
  // homedir() at build time and globs the whole user profile, which dies on the
  // profile's junction loops. lib/user-home.ts exists to keep it dynamic.
  const guarded = [
    "lib/file-access.ts",
    "lib/directory-browser.ts",
    "lib/skill-lock.ts",
    "app/api/cwd/validate/route.ts",
    "lib/default-cwd.ts",
    "lib/settings-path-display.ts",
    "lib/linked-directory.ts",
    "lib/skill-control-runtime.ts",
    "lib/chat-workspace-policy.ts",
    "lib/chat-file-access.ts",
    "lib/cc-haha-skills.ts",
  ];

  for (const file of guarded) {
    const source = await readText(join(root, file), "utf8");
    const code = source.replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, "");
    assert.doesNotMatch(
      code,
      /\bhomedir\s*\(/,
      `${file} calls homedir() directly — use userHome() from lib/user-home.ts instead`,
    );
    assert.match(code, /userHome\s*\(/, `${file} should resolve the home directory via userHome()`);
  }

  // The real skill catalogue and home resolution moved to the reviewed
  // app-owned control port. Guard both the new runtime and its caller.
  const skillRoute = (await readText(join(root, "app/api/skills/route.ts"), "utf8"))
    .replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, "");
  assert.doesNotMatch(skillRoute, /\bhomedir\s*\(/);
  assert.match(skillRoute, /import\s*\{\s*skillControl\s*\}\s*from\s*["']@\/lib\/skill-control-runtime["']/);
  assert.match(skillRoute, /\bskillControl\.read\s*\(/);
  assert.match(skillRoute, /\bskillControl\.toggle\s*\(/);

  // Display logic is now shared by both model settings callers. Keep the
  // original consumer guarded as well: neither may reintroduce its own
  // literal home resolution or bypass the separately traced helper.
  for (const file of ["lib/enabled-models-runtime.ts", "lib/default-preferences.ts"]) {
    const source = await readText(join(root, file), "utf8");
    const code = source.replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, "");
    assert.doesNotMatch(code, /\bhomedir\s*\(/, `${file} calls homedir() directly`);
    assert.match(code, /import\s*\{\s*displaySettingsPath\s*\}\s*from\s*["']\.\/settings-path-display["']/);
    assert.match(code, /\bdisplaySettingsPath\s*\(/, `${file} must use the shared path-display helper`);
  }
});

test("the Windows debug workflow cannot release or sign anything", async () => {
  const workflow = await readText(
    join(root, ".github", "workflows", "windows-build-debug.yml"),
    "utf8",
  );

  // Manual only, and it must never touch signing keys or create a release.
  assert.match(workflow, /on:\s*\n\s*workflow_dispatch:/);
  assert.doesNotMatch(workflow, /schedule:/);
  assert.doesNotMatch(workflow, /tauri-action/);
  assert.doesNotMatch(workflow, /TAURI_SIGNING_PRIVATE_KEY/);
  assert.doesNotMatch(workflow, /gh release/);
  assert.match(workflow, /contents: read/);
  assert.match(workflow, /trace-stray-scandir\.cjs/);
});

test("desktop staging ships node-pty native prebuilds with executable helpers", async () => {
  const prepareSource = await readText(new URL("./prepare-desktop.mjs", import.meta.url), "utf8");
  // Next's tracer cannot follow node-pty's runtime-computed prebuilds path;
  // staging must copy the tree and fix the macOS spawn-helper bits for both
  // darwin variants (a staged build may run on either architecture).
  assert.match(prepareSource, /node_modules", "node-pty"\)/);
  assert.match(prepareSource, /\["darwin-arm64", "darwin-x64"\]/);
  assert.match(prepareSource, /chmod\(join\(ptyDestination, "prebuilds", variant, "spawn-helper"\), 0o755\)/);
});

test("desktop staging ships the Amazon Bedrock SDK the file tracer cannot see", async () => {
  const prepareSource = await readText(new URL("./prepare-desktop.mjs", import.meta.url), "utf8");
  // bedrock-converse-stream.lazy.js imports through a variable specifier on
  // purpose, so Next never traces @aws-sdk/client-bedrock-runtime into the
  // standalone server. Packaging must stage that closure itself.
  assert.match(prepareSource, /bedrock-converse-stream\.js/);
  assert.match(prepareSource, /stageResolvedClosure\(/);
  assert.match(prepareSource, /@aws-sdk\/client-bedrock-runtime/);
  assert.match(prepareSource, /@smithy\/node-http-handler/);
  assert.match(prepareSource, /http-proxy-agent/);
  assert.match(prepareSource, /https-proxy-agent/);
});

test("desktop staging keeps koffi external and ships its platform native package", async () => {
  const prepareSource = await readText(new URL("./prepare-desktop.mjs", import.meta.url), "utf8");
  const nextConfig = await readText(new URL("../next.config.ts", import.meta.url), "utf8");
  // webpack cannot parse koffi's .node binding; the server bundle must leave it
  // to Node (serverExternalPackages) instead of inlining it.
  assert.match(nextConfig, /serverExternalPackages:\s*\[[\s\S]*?"koffi"/);
  // koffi loads @koromix/koffi-<platform> through an optional dependency the
  // tracer cannot follow, so packaging stages the resolved closure itself.
  assert.match(prepareSource, /node_modules", "koffi", "package\.json"\)/);
  assert.match(prepareSource, /specifiers: \["koffi"\]/);
});

test("the Tauri crates stay on the npm packages' major/minor", async () => {
  // `tauri build` aborts six minutes into every platform of a signed release
  // with "Found version mismatched Tauri packages" when a `tauri-plugin-*`
  // crate and its `@tauri-apps/plugin-*` npm package (or `tauri` and
  // `@tauri-apps/api`) sit on different major/minor releases. v0.4.7 died
  // exactly this way: the component sync ran a plain `npm install`, which
  // re-resolved the caret ranges to plugin-updater 2.12.0 / plugin-notification
  // 2.4.0 while Cargo.lock kept 2.10.1 / 2.3.3. Both halves are committed
  // files, so the comparison the CLI performs belongs in this suite rather than
  // on three runners.
  const cargoLock = await readText(join(root, "src-tauri", "Cargo.lock"), "utf8");
  const npmLock = JSON.parse(await readText(join(root, "package-lock.json"), "utf8"));
  const release = (version) => version.split(".").slice(0, 2).join(".");

  const crateVersions = new Map();
  for (const [, name, version] of cargoLock.matchAll(
    /\[\[package\]\]\nname = "([^"]+)"\nversion = "([^"]+)"/g,
  )) {
    crateVersions.set(name, version);
  }

  const npmVersions = new Map();
  for (const [path, entry] of Object.entries(npmLock.packages)) {
    const name = path.match(/(?:^|\/)node_modules\/(@tauri-apps\/[^/]+)$/)?.[1];
    if (!name) continue;
    npmVersions.set(name, [...(npmVersions.get(name) ?? []), entry.version]);
  }

  // Same pairing and the same skip rule as the CLI: a crate without an npm twin
  // (tauri-plugin-fs here) is not compared, only what both sides install.
  const pairs = [["tauri", "@tauri-apps/api"]];
  for (const crate of crateVersions.keys()) {
    if (crate.startsWith("tauri-plugin-")) {
      pairs.push([crate, `@tauri-apps/plugin-${crate.slice("tauri-plugin-".length)}`]);
    }
  }

  const mismatched = [];
  for (const [crate, npm] of pairs) {
    const crateVersion = crateVersions.get(crate);
    if (!crateVersion || !npmVersions.has(npm)) continue;
    for (const npmVersion of npmVersions.get(npm)) {
      if (release(crateVersion) !== release(npmVersion)) {
        mismatched.push(`${crate} (v${crateVersion}) : ${npm} (v${npmVersion})`);
      }
    }
  }

  assert.deepEqual(
    mismatched,
    [],
    "align them in src-tauri/Cargo.lock (cargo update -p <crate> --precise <version>)",
  );
});

test("the Intel backfill only adds to a published release", async () => {
  const workflow = await readText(
    join(root, ".github", "workflows", "release-add-intel-mac.yml"),
    "utf8",
  );

  assert.match(workflow, /on:\s*\n\s*workflow_dispatch:/);
  // Builds the release's own source, signed with the release key.
  assert.match(workflow, /ref: v\$\{\{ inputs\.version \}\}/);
  assert.match(workflow, /test "\$\(node -p "require\('\.\/src-tauri\/pi-agent-desktop-package\.json'\)\.version"\)" = "\$VERSION"/);
  assert.match(workflow, /TAURI_SIGNING_PRIVATE_KEY: \$\{\{ secrets\.TAURI_SIGNING_PRIVATE_KEY \}\}/);
  assert.match(workflow, /architecture: x64/);
  assert.match(workflow, /test "\$archs" = "x86_64"/);
  assert.match(workflow, /PAYLOAD_CANARY: "1"/);
  assert.match(workflow, /npx tauri build --target x86_64-apple-darwin/);
  // Never a draft or prerelease, never a second Intel DMG, and it shares the
  // release workflow's lock so the two cannot race on latest.json.
  assert.match(workflow, /test "\$\(jq -r \.isDraft <<<"\$release"\)" = false/);
  assert.match(workflow, /already has an Intel Mac DMG/);
  assert.match(workflow, /group: pi-agent-desktop-release/);
  // latest.json keeps every existing platform and gains darwin-x86_64.
  assert.match(workflow, /\.platforms\["darwin-x86_64"\] = \{signature: \$signature, url: \$url\}/);
  assert.match(workflow, /jq -e '\.platforms\["darwin-aarch64"\] and \.platforms\["darwin-x86_64"\]'/);
  // It touches assets only: publishing state belongs to release.yml.
  assert.doesNotMatch(workflow, /gh release edit/);
  assert.doesNotMatch(workflow, /tauri-action/);
  assert.match(workflow, /update-homebrew-cask\.mjs "\$VERSION" "\$arm_digest" "\$intel_digest"/);
});

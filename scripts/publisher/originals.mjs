// Data-only intake. Authenticate original SDKs before any candidate dependency executes.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { lstat, readFile, readdir, realpath } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import {
  authenticateMember,
  authenticateProduction,
  stagingArchive,
  publicBytes,
  archiveBytes,
} from "./authentication.mjs";
import {
  pinSigner,
  protocolPackage,
  unifiedMembers,
  unifiedRelease,
  unifiedSigner,
} from "./sdk-signer.mjs";
import { assertSdkFloor } from "./release-gates.mjs";
import { originalOfflineRuntime } from "../lib/native-offline-shell.mjs";
import { readTarMember } from "../lib/tar-member.mjs";
const hash = (bytes, algorithm = "sha256") =>
  createHash(algorithm)
    .update(bytes)
    .digest(algorithm === "sha512" ? "base64" : "hex");
const json = async (path) => JSON.parse(await readFile(path, "utf8"));
// The shared UI pin is an exact npm version, beta (0.1.0-beta.N) or plain (0.1.0 on).
export const exactUiVersion = /^\d+\.\d+\.\d+(?:-[\w.]+)?$/;
export const digestNames = ["TASKNOTES_TRUST_ASSET_SHA256"];
export function protectedHashes(env = process.env) {
  assert.match(
    env.TASKNOTES_TRUST_ASSET_SHA256 ?? "",
    /^[a-f0-9]{64}$/,
    "protected TASKNOTES_TRUST_ASSET_SHA256 required",
  );
  return { TASKNOTES_TRUST_ASSET_SHA256: env.TASKNOTES_TRUST_ASSET_SHA256 };
}
export function originalMembers(bytes) {
  if (typeof bytes === "string") bytes = readFileSync(bytes);
  return JSON.parse(
    execFileSync(
      "python3",
      ["-B", fileURLToPath(new URL("./archive-members.py", import.meta.url))],
      { input: bytes, encoding: "utf8", maxBuffer: 16 * 1024 * 1024 },
    ),
  );
}
function member(bytes, path) {
  assert(
    originalMembers(bytes).some((m) => m.path === path),
    "missing SDK original",
  );
  return readTarMember(bytes, `package/${path}`, {
    maxBuffer: 128 * 1024 * 1024,
  });
}
async function regular(root, path) {
  assert(
    path
      .split("/")
      .every((p) => /^[\w.@~-]+$/.test(p) && p !== "." && p !== ".."),
    "unsafe original path",
  );
  const full = join(root, path);
  assert(
    (await lstat(full)).isFile() && (await realpath(full)) === full,
    "nonregular original",
  );
  return readFile(full);
}
export async function installedMembers(root, ignored = new Set()) {
  const rows = [];
  async function walk(dir, prefix = "") {
    for (const name of await readdir(dir)) {
      const path = join(dir, name),
        rel = prefix + name,
        stat = await lstat(path);
      if (ignored.has(rel)) continue; // Installer-only namespace, only if archive owns no member there.
      assert(!stat.isSymbolicLink(), "installed original symlink");
      if (stat.isDirectory()) await walk(path, rel + "/");
      else {
        assert(
          stat.isFile() &&
            stat.size <= 128 * 1024 * 1024 &&
            rows.length < 10000,
          "installed original bound",
        );
        const bytes = await readFile(path);
        rows.push({ path: rel, bytes: bytes.length, sha256: hash(bytes) });
      }
    }
  }
  await walk(root);
  return rows.sort((a, b) => (a.path < b.path ? -1 : 1));
}
export async function productionPin(root) {
  const pkg = await json(join(root, "package.json")),
    spec = pkg.dependencies["@mdbase-dev/sdk"];
  assert.match(
    spec,
    /^file:vendor\/[\w.-]+\.tgz$/,
    "committed SDK original required",
  );
  const directory = "vendor",
    pins = [];
  for (const name of await readdir(join(root, directory)))
    if (/^sdk-production-[\w.-]+\.json$/.test(name)) {
      const pin = await json(join(root, directory, name));
      if (
        pin.artifact === spec.slice("file:vendor/".length) &&
        pin.environment === "production"
      )
        pins.push(pin);
    }
  assert.equal(pins.length, 1, "unique production SDK pin required");
  const pin = pins[0],
    bytes = await regular(root, directory + "/" + pin.artifact);
  assert.equal(pin.schema, "tnapp/production-sdk-original/1");
  assert.equal(pin.sha256, hash(bytes), "committed SDK archive mismatch");
  assert.equal(pin.bytes, bytes.length);
  assert.equal(pin.sri, "sha512-" + hash(bytes, "sha512"));
  // The receipt names its signer: legacy originals or the unified publisher's exact version tag.
  const signer = pinSigner(pin);
  assert(signer, "production publication identity");
  return { pin, bytes, spec, signer };
}
const registryTarball = (name, version) =>
  `https://registry.npmjs.org/${name}/-/${name.split("/")[1]}-${version}.tgz`;
const lockBlock = (lock, key) =>
  lock.split(`\n  ${key}:\n`)[1]?.split(/\n {2}[^ ]/)[0];
/** The frozen registry integrity of an exact npm package entry in the pnpm lock. */
export function lockedIntegrity(lock, name, version) {
  const integrity =
    /resolution: \{integrity: (sha512-[A-Za-z0-9+/]+={0,2})\}/.exec(
      lockBlock(lock, `'${name}@${version}'`) ?? "",
    )?.[1];
  assert(integrity, `frozen ${name}@${version} integrity required`);
  return integrity;
}
// A unified SDK takes its protocol from npm at its own version and bundles
// none; it carries the release record of the candidate it was promoted from.
export function assertUnifiedSdk(manifest, pin) {
  assert.equal(
    manifest.dependencies?.[protocolPackage],
    pin.version,
    "unified SDK must depend on the protocol at its own version",
  );
  assert(
    !manifest.bundleDependencies?.length &&
      !manifest.bundledDependencies?.length &&
      !pin.bundledDependencies?.length,
    "unified SDK must bundle nothing",
  );
  assert(
    unifiedRelease(manifest, pin.version, pin.sourceCommit),
    "unified SDK release record",
  );
}
// The pnpm importers (the root and every workspace) the frozen lock records.
async function importers(root, lock) {
  const section = lock.split("\nimporters:\n")[1]?.split("\npackages:\n")[0];
  assert(section, "frozen lock importers required");
  const spaces = [];
  for (const [, path] of section.matchAll(/^ {2}(\S+):$/gm))
    spaces.push({
      path,
      pkg: await json(join(root, path, "package.json")),
    });
  return spaces;
}
// Every importer that installs a unified member from npm pins it at the SDK's
// release version, frozen at that version in the lock. TaskNotes imports the
// protocol directly, so the root pins all three.
async function unifiedMemberPins(root, lock, pin) {
  const integrities = {};
  const spaces = await importers(root, lock);
  for (const name of unifiedMembers) {
    let pinned = false;
    for (const { path, pkg } of spaces)
      for (const section of [
        "dependencies",
        "devDependencies",
        "optionalDependencies",
      ]) {
        const spec = pkg[section]?.[name];
        if (spec === undefined || /^(workspace|link|catalog):/.test(spec))
          continue;
        assert.equal(
          spec,
          pin.version,
          `${path}: ${name} must be pinned at the SDK release version`,
        );
        assert(
          lockBlock(lock, path)?.includes(
            `'${name}':\n        specifier: ${spec}\n        version: ${spec}`,
          ),
          `${path}: frozen ${name} importer`,
        );
        pinned = true;
      }
    assert(pinned, `${name} must be pinned at the SDK release version`);
    integrities[name] = lockedIntegrity(lock, name, pin.version);
  }
  return integrities;
}
/**
 * Offline SDK intake: the committed receipt and original, the frozen lock and
 * the installed production SDK's name and version. For a unified release,
 * every consumed member (protocol, UI, i18n) is pinned and locked at the SDK's
 * version, and the installed protocol is that release.
 */
export async function sdkIntake(root) {
  const { pin, bytes, spec, signer } = await productionPin(root);
  const lock = (await readFile(join(root, "pnpm-lock.yaml"))).toString();
  assert(
    lockBlock(lock, `'@mdbase-dev/sdk@${spec}'`)?.includes(
      `integrity: ${pin.sri}`,
    ),
    "frozen SDK integrity",
  );
  const archiveManifest = JSON.parse(member(bytes, "package.json"));
  assert.equal(archiveManifest.name, "@mdbase-dev/sdk", "SDK archive identity");
  assert.equal(archiveManifest.version, pin.version, "SDK archive identity");
  const unified = signer === unifiedSigner;
  if (unified) assertUnifiedSdk(archiveManifest, pin);
  const members = unified ? await unifiedMemberPins(root, lock, pin) : {};
  const installed = await json(
    join(root, "node_modules/@mdbase-dev/sdk/package.json"),
  );
  assert.equal(installed.name, "@mdbase-dev/sdk", "installed SDK name");
  assert.equal(installed.version, pin.version, "installed SDK version");
  if (unified)
    for (const name of unifiedMembers) {
      const installedMember = await json(
        join(root, "node_modules", name, "package.json"),
      );
      assert.equal(
        installedMember.version,
        pin.version,
        `installed ${name} version`,
      );
    }
  return { pin, signer, members };
}
export async function compareInstalled(
  root,
  archives,
  { fetchImpl = fetch } = {},
) {
  const spaces = [{ path: ".", pkg: await json(join(root, "package.json")) }];
  for (const archive of Object.values(archives)) {
    const bytes = archive.path.startsWith("https:")
      ? await archiveBytes(archive.path, fetchImpl)
      : await regular(root, archive.path);
    assert.equal(hash(bytes), archive.sha256, "comparison archive changed");
    const members = originalMembers(bytes),
      owns = (path) =>
        members.some((m) => m.path === path || m.path.startsWith(path + "/"));
    const ignored = !owns("node_modules")
      ? new Set(["node_modules"])
      : !owns("node_modules/.bin")
        ? new Set(["node_modules/.bin"])
        : new Set();
    for (const { path, pkg } of spaces)
      if (pkg.dependencies?.[archive.name]) {
        const installed = await realpath(
          join(root, path, "node_modules", archive.name),
        );
        assert(
          !relative(root, installed).startsWith(".."),
          "installed originals outside checkout",
        );
        assert.deepEqual(
          await installedMembers(installed, ignored),
          members,
          "ALL installed originals differ: " + path + "/" + archive.name,
        );
      }
  }
}
export function assertFrozenOriginal(lock, name, specifier, original) {
  const alias = name === "@tasknotes/direct-sdk";
  const key = `${alias ? "@mdbase-dev/sdk" : name}@${specifier}`;
  const dependencies = lock
    .split("\n  .:\n    dependencies:\n")[1]
    ?.split(/\n {4}\S/)[0];
  assert(
    dependencies?.includes(
      `      ${name.startsWith("@") ? `'${name}'` : name}:\n        specifier: ${specifier}\n        version: ${alias ? `'${key}'` : specifier}\n`,
    ),
    "frozen original importer: " + name,
  );
  const entry = (
    lock.split("\n  '" + key + "':\n")[1] ?? lock.split("\n  " + key + ":\n")[1]
  )?.split(/\n {2}[^ ]/)[0];
  assert(
    entry?.includes("integrity: sha512-" + hash(original, "sha512")),
    "frozen original integrity: " + name,
  );
  if (alias) {
    assert.equal(
      specifier,
      `file:vendor/sdk-self-hosted-${hash(original)}.tgz`,
      "direct SDK content-addressed filename",
    );
  }
}

export async function loadOriginals({
  target,
  repoRoot,
  hashes,
  installed = false,
  fetchImpl = fetch,
  authenticate = authenticateProduction,
  stage = stagingArchive,
  authenticateNpmMember = authenticateMember,
}) {
  assert(["production", "staging"].includes(target));
  protectedHashes(hashes);
  const {
    pin,
    bytes: production,
    spec,
    signer,
  } = await productionPin(repoRoot);
  const unified = signer === unifiedSigner;
  const lockBytes = await readFile(join(repoRoot, "pnpm-lock.yaml")),
    lock = lockBytes.toString();
  // A unified release's members come from npm at the SDK's version, signed by the same tag run and source.
  const members = {};
  if (unified) {
    assertUnifiedSdk(JSON.parse(member(production, "package.json")), pin);
    for (const [name, integrity] of Object.entries(
      await unifiedMemberPins(repoRoot, lock, pin),
    ))
      members[name] = await authenticateNpmMember(name, pin, integrity, {
        fetchImpl,
      });
  }
  const auth = await authenticate(pin, production, { fetchImpl });
  const archives = {};
  const productionPath = "vendor/" + pin.artifact;
  const sdkEntry = lock
    .split("\n  '@mdbase-dev/sdk@" + spec + "':\n")[1]
    ?.split(/\n {2}[^ ]/)[0];
  assert(sdkEntry?.includes("integrity: " + pin.sri), "frozen SDK integrity");
  assert(
    lock.includes(
      "'@mdbase-dev/sdk':\n        specifier: " +
        spec +
        "\n        version: " +
        spec,
    ),
    "frozen SDK importer",
  );
  await assertSdkFloor(pin, { fetchImpl });
  let bytes = production,
    authentication = auth,
    sdkPath = productionPath;
  if (target === "staging") {
    const verified = await stage(pin, { fetchImpl });
    bytes = verified.bytes;
    authentication = verified.authentication;
    sdkPath = verified.path;
    assert.equal(
      authentication.source,
      pin.sourceCommit,
      "staging producer mismatch",
    );
    assert.match(
      sdkPath,
      /^https:\/\/github.com\/mdbase-dev\/mdbase-connect\/releases\/download\/sdk-v[\w.-]+\/sdk-staging.tgz$/,
    );
  }
  archives.sdk = {
    name: "@mdbase-dev/sdk",
    path: sdkPath,
    bytes: bytes.length,
    sha256: hash(bytes),
    sri: "sha512-" + hash(bytes, "sha512"),
  };
  const rootPackage = await json(join(repoRoot, "package.json"));
  for (const [name, specifier] of Object.entries(rootPackage.dependencies)) {
    if (name === "@mdbase-dev/sdk" || !specifier.startsWith("file:")) continue;
    assert.match(
      specifier,
      /^file:vendor\/[\w.-]+\.tgz$/,
      "vendored original required",
    );
    const path = specifier.slice(5),
      original = await regular(repoRoot, path);
    assertFrozenOriginal(lock, name, specifier, original);
    archives[name] = { name, path, sha256: hash(original) };
  }
  const pkg = await json(join(repoRoot, "package.json")),
    version = pkg.dependencies["@mdbase-dev/ui"];
  assert.match(version, exactUiVersion);
  const uiEntry = lock
    .split(`\n  '@mdbase-dev/ui@${version}':\n`)[1]
    ?.split(/\n {2}[^ ]/)[0];
  const integrity =
    /resolution: \{integrity: (sha512-[A-Za-z0-9+/]+={0,2})\}/.exec(
      uiEntry ?? "",
    )?.[1];
  assert(integrity, "frozen UI integrity required");
  if (unified) {
    assert.equal(
      version,
      pin.version,
      "UI must be pinned at the SDK release version",
    );
    assert.equal(
      integrity,
      members["@mdbase-dev/ui"].integrity,
      "UI frozen integrity",
    );
  }
  const uiPath = `https://registry.npmjs.org/@mdbase-dev/ui/-/ui-${version}.tgz`,
    ui = await publicBytes(uiPath, fetchImpl);
  assert.equal(
    "sha512-" + hash(ui, "sha512"),
    integrity,
    "UI frozen archive integrity",
  );
  archives.ui = { name: "@mdbase-dev/ui", path: uiPath, sha256: hash(ui) };
  if (unified)
    // The registry bytes the lock and provenance already bound; the root installs both.
    for (const [key, name] of [
      ["protocol", protocolPackage],
      ["i18n", "@mdbase-dev/i18n"],
    ]) {
      const path = registryTarball(name, pin.version),
        bytes = await publicBytes(path, fetchImpl);
      assert.equal(
        "sha512-" + hash(bytes, "sha512"),
        members[name].integrity,
        `${name} archive`,
      );
      archives[key] = { name, path, sha256: hash(bytes) };
    }
  const publication = (
    await json(join(repoRoot, "config/sdk-publication.json"))
  ).sdkPublication;
  const trust = publication.environments[target],
    provenance = JSON.parse(member(bytes, "dist/native/provenance.json"));
  const manifest = JSON.parse(member(bytes, "package.json"));
  assert.equal(manifest.name, trust.package);
  assert.equal(manifest.version, pin.version);
  // Every unified environment takes the protocol release from npm and bundles nothing.
  if (unified) assertUnifiedSdk(manifest, pin);
  assert.equal(provenance.schema, "mdbase-sdk/npm-publication/1");
  assert.equal(provenance.commit, pin.sourceCommit);
  assert.equal(provenance.environment, target);
  assert.deepEqual(provenance.trust, trust);
  const module = member(bytes, "dist/application/packaged-trust.js");
  const literal = /^const metadata = (\{.*\});$/m.exec(module.toString());
  assert(literal, "packaged trust literal");
  const release = JSON.parse(literal[1]);
  assert.equal(release.environment, target);
  assert.equal(release.cpOrigin, trust.cpOrigin);
  assert.equal(release.logOrigin, trust.logOrigin);
  assert.deepEqual(release.source, {
    repository: "mdbase-dev/mdbase-connect",
    commit: trust.sourceCommit,
    version: trust.sourceVersion,
  });
  for (const digest of [
    release.assetSha256,
    trust.sha256,
    hash(await regular(repoRoot, `config/next-trust/${target}.json`)),
  ])
    assert.equal(
      digest,
      hashes.TASKNOTES_TRUST_ASSET_SHA256,
      "protected trust hash mismatch",
    );
  const assetPins = JSON.parse(
      member(bytes, "dist/application/asset-pins.json"),
    ),
    nativeAssets = {};
  assert.deepEqual(assetPins.runtime, provenance.runtime);
  for (const [name, pin] of [
    ["runtime.wasm", assetPins.runtime],
    ["sqlite3.wasm", assetPins.sqlite],
    ["sqlite3.js", assetPins.sqlite.initializer],
  ]) {
    const original = member(bytes, "dist/native/" + name);
    assert.equal(pin.sha256, hash(original));
    assert.equal(pin.bytes, original.length);
    nativeAssets[name] = { sha256: hash(original), bytes: original.length };
  }
  const offlineShell = originalOfflineRuntime(
    member(bytes, "dist/offline-shell-worker.js"),
  );
  if (installed) await compareInstalled(repoRoot, archives, { fetchImpl });
  return {
    environment: target,
    release,
    nativeAssets,
    offlineShell,
    archives,
    authentication,
    ...(unified ? { members: Object.values(members) } : {}),
    lockSha256: hash(lockBytes),
    protectedHashes: hashes,
    production: { path: productionPath, sri: pin.sri, version: pin.version },
    sdkSource: pin.sourceCommit,
    trust,
    appOrigin:
      target === "production"
        ? "https://app.tasknotes.dev"
        : "https://staging.tasknotes.dev",
  };
}

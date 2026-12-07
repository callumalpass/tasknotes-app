// Unified npm publisher intake: fixtures and transport doubles only, no network.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  cp,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";
import {
  authenticateMember,
  authenticateProduction,
  stagingArchive,
} from "./authentication.mjs";
import {
  assertUnifiedSdk,
  compareInstalled,
  loadOriginals,
  lockedIntegrity,
  productionPin,
  sdkIntake,
} from "./originals.mjs";
import { provenanceSource } from "./sdk-provenance.mjs";
import {
  legacySigner,
  pinSigner,
  protocolPackage,
  repository,
  signerRefs,
  unifiedMembers,
  unifiedRelease,
  unifiedSigner,
} from "./sdk-signer.mjs";

const repoRoot = fileURLToPath(new URL("../../", import.meta.url));
const publication = JSON.parse(
  await readFile(join(repoRoot, "config/sdk-publication.json"), "utf8"),
).sdkPublication;
const hashes = {
  TASKNOTES_TRUST_ASSET_SHA256: publication.environments.production.sha256,
};
const sha = (bytes, algorithm = "sha256") =>
  createHash(algorithm)
    .update(bytes)
    .digest(algorithm === "sha512" ? "base64" : "hex");
const sri = (bytes) => "sha512-" + sha(bytes, "sha512");
const commit = "c".repeat(40),
  version = "0.9.15",
  tag = `refs/tags/v${version}`;
const release = (overrides = {}) => ({
  commit,
  candidate: `${version}-rc.2`,
  ...overrides,
});
const unifiedPin = (overrides = {}) => ({
  version,
  sourceCommit: commit,
  sri: "sha512-sdk",
  publication: {
    repository,
    workflow: `.github/workflows/${unifiedSigner}`,
    ref: tag,
    ...overrides,
  },
});
const identity = (workflow, ref) =>
  `https://github.com/${repository}/.github/workflows/${workflow}@${ref}`;

describe("signer selection", () => {
  it("accepts the legacy signer from main or its tag and the unified signer only from the exact stable tag", () => {
    const legacy = (ref) => ({
      version: "0.9.14",
      publication: {
        repository,
        workflow: `.github/workflows/${legacySigner}`,
        ref,
      },
    });
    assert.equal(pinSigner(legacy("refs/tags/v0.9.14")), legacySigner);
    assert.equal(pinSigner(legacy("refs/heads/main")), legacySigner);
    assert.equal(pinSigner(unifiedPin()), unifiedSigner);
    for (const changed of [
      { ref: "refs/heads/main" },
      { ref: `refs/tags/v${version}-rc.2` },
      { ref: `refs/tags/sdk-v${version}` },
      { ref: "refs/tags/v0.9.16" },
      { workflow: ".github/workflows/release.yml" },
      { repository: "other/connect" },
    ])
      assert.equal(
        pinSigner(unifiedPin(changed)),
        undefined,
        JSON.stringify(changed),
      );
    // The unified signer never signs a prerelease version.
    assert.deepEqual(signerRefs(unifiedSigner, "0.9.15-rc.2"), []);
    assert.equal(
      pinSigner({
        ...unifiedPin({ ref: "refs/tags/v0.9.15-rc.2" }),
        version: "0.9.15-rc.2",
      }),
      undefined,
    );
  });

  it("requires the release record of the stable's own candidate and source", () => {
    assert.ok(unifiedRelease({ mdbaseRelease: release() }, version, commit));
    for (const record of [
      undefined,
      release({ commit: "d".repeat(40) }),
      release({ candidate: "0.9.16-rc.1" }),
      release({ candidate: `${version}-rc.0` }),
      release({ candidate: version }),
      release({ candidate: undefined }),
    ])
      assert.ok(
        !unifiedRelease({ mdbaseRelease: record }, version, commit),
        JSON.stringify(record),
      );
  });

  it("binds npm provenance to the signer's refs", () => {
    const integrity = sri(Buffer.from("x"));
    const bundle = (workflow, ref) => ({
      dsseEnvelope: {
        payload: Buffer.from(
          JSON.stringify({
            predicateType: "https://slsa.dev/provenance/v1",
            subject: [
              {
                name: `pkg:npm/%40mdbase-dev/sdk@${version}`,
                digest: {
                  sha512: Buffer.from(integrity.slice(7), "base64").toString(
                    "hex",
                  ),
                },
              },
            ],
            predicate: {
              buildDefinition: {
                externalParameters: {
                  workflow: {
                    repository: `https://github.com/${repository}`,
                    path: `.github/workflows/${workflow}`,
                    ref,
                  },
                },
                resolvedDependencies: [
                  {
                    uri: `git+https://github.com/${repository}@${ref}`,
                    digest: { gitCommit: commit },
                  },
                ],
              },
            },
          }),
        ).toString("base64"),
      },
    });
    const baseline = (workflow) => ({
      version,
      entry: { dist: { integrity } },
      workflow,
    });
    assert.deepEqual(
      provenanceSource(
        bundle(unifiedSigner, tag),
        baseline(unifiedSigner),
        "@mdbase-dev/sdk",
      ),
      { commit, identity: identity(unifiedSigner, tag) },
    );
    for (const [workflow, ref] of [
      [unifiedSigner, "refs/heads/main"],
      [unifiedSigner, `refs/tags/v${version}-rc.2`],
      [legacySigner, tag],
    ])
      assert.throws(() =>
        provenanceSource(
          bundle(workflow, ref),
          baseline(unifiedSigner),
          "@mdbase-dev/sdk",
        ),
      );
    assert.equal(
      provenanceSource(
        bundle(legacySigner, "refs/heads/main"),
        baseline(legacySigner),
        "@mdbase-dev/sdk",
      ).commit,
      commit,
    );
  });
});

describe("unified npm authentication", () => {
  const bytes = Buffer.from("unified sdk");
  const pin = { ...unifiedPin(), sri: sri(bytes) };
  const entry = (name, overrides = {}) => ({
    name,
    version,
    dist: {
      integrity: name === "@mdbase-dev/sdk" ? pin.sri : `sha512-${name}`,
    },
    mdbaseRelease: release(),
    ...overrides,
  });
  const fetchFor = (entries) => async (url) => {
    const name = Object.keys(entries).find(
      (name) => url === `https://registry.npmjs.org/${name}/${version}`,
    );
    assert.ok(name, `unexpected read ${url}`);
    return Response.json(entries[name]);
  };
  const prove =
    (source = commit, workflow = unifiedSigner, ref = tag) =>
    async (_name, baseline) => {
      assert.equal(baseline.workflow, unifiedSigner);
      return { commit: source, identity: identity(workflow, ref) };
    };

  it("accepts a unified stable SDK signed at its exact tag with its own release record", async () => {
    const sdk = entry("@mdbase-dev/sdk");
    assert.deepEqual(
      await authenticateProduction(pin, bytes, {
        fetchImpl: fetchFor({ "@mdbase-dev/sdk": sdk }),
        prove: prove(),
      }),
      {
        kind: "npm-provenance",
        version,
        source: commit,
        signer: unifiedSigner,
      },
    );
    for (const [label, changed, proof] of [
      ["no release record", { mdbaseRelease: undefined }, prove()],
      [
        "foreign release record",
        { mdbaseRelease: release({ commit: "d".repeat(40) }) },
        prove(),
      ],
      ["another source", {}, prove("d".repeat(40))],
      ["legacy-signed package", {}, prove(commit, legacySigner)],
      ["main ref", {}, prove(commit, unifiedSigner, "refs/heads/main")],
    ])
      await assert.rejects(
        authenticateProduction(pin, bytes, {
          fetchImpl: fetchFor({ "@mdbase-dev/sdk": { ...sdk, ...changed } }),
          prove: proof,
        }),
        /SDK authentication refusal/,
        label,
      );
    await assert.rejects(
      authenticateProduction(
        { ...pin, ...unifiedPin({ ref: "refs/heads/main" }) },
        bytes,
        { fetchImpl: fetchFor({ "@mdbase-dev/sdk": sdk }), prove: prove() },
      ),
      /production publication identity/,
    );
  });

  it("authenticates each member from the same tag run, source and locked integrity", async () => {
    for (const name of unifiedMembers) {
      const fetchImpl = fetchFor({ [name]: entry(name) });
      assert.deepEqual(
        await authenticateMember(name, pin, `sha512-${name}`, {
          fetchImpl,
          prove: prove(),
        }),
        {
          kind: "npm-provenance",
          name,
          version,
          source: commit,
          integrity: `sha512-${name}`,
        },
      );
      for (const [label, integrity, options, refusal] of [
        [
          "moved integrity",
          "sha512-other",
          { fetchImpl, prove: prove() },
          /integrity mismatch/,
        ],
        [
          "another source",
          `sha512-${name}`,
          { fetchImpl, prove: prove("d".repeat(40)) },
          /provenance source mismatch/,
        ],
        [
          "legacy signer",
          `sha512-${name}`,
          { fetchImpl, prove: prove(commit, legacySigner) },
          /provenance source mismatch/,
        ],
        [
          "release candidate tag",
          `sha512-${name}`,
          { fetchImpl, prove: prove(commit, unifiedSigner, `${tag}-rc.2`) },
          /provenance source mismatch/,
        ],
        [
          "foreign release record",
          `sha512-${name}`,
          {
            fetchImpl: fetchFor({
              [name]: entry(name, {
                mdbaseRelease: release({ commit: "d".repeat(40) }),
              }),
            }),
            prove: prove(),
          },
          /release record mismatch/,
        ],
        [
          "another version",
          `sha512-${name}`,
          {
            fetchImpl: fetchFor({ [name]: entry(name, { version: "0.9.14" }) }),
            prove: prove(),
          },
          /version\/integrity mismatch/,
        ],
      ])
        await assert.rejects(
          authenticateMember(name, pin, integrity, options),
          refusal,
          `${name}: ${label}`,
        );
    }
    // A legacy SDK has no npm members.
    const legacy = {
      ...pin,
      version: "0.9.14",
      publication: {
        ...pin.publication,
        workflow: `.github/workflows/${legacySigner}`,
        ref: "refs/tags/v0.9.14",
      },
    };
    await assert.rejects(
      authenticateMember(protocolPackage, legacy, "sha512-x", {
        fetchImpl: fetchFor({}),
        prove: prove(),
      }),
      /only a unified SDK release/,
    );
  });

  it("verifies the staging original against the unified workflow, exact tag and source", async () => {
    const staging = Buffer.from("staging"),
      proof = Buffer.from("{}"),
      releaseTag = `sdk-v${version}`;
    const prefix = `https://github.com/${repository}/releases/download/${releaseTag}/`;
    const githubRelease = {
      tag_name: releaseTag,
      prerelease: false,
      draft: false,
      assets: [
        {
          name: "sdk-staging.tgz",
          digest: "sha256:" + sha(staging),
          browser_download_url: prefix + "sdk-staging.tgz",
        },
        {
          name: "sdk-staging.tgz.sigstore.json",
          digest: "sha256:" + sha(proof),
          browser_download_url: prefix + "sdk-staging.tgz.sigstore.json",
        },
      ],
    };
    const fetchImpl = async (url) =>
      url.includes("api.github.com")
        ? Response.json(githubRelease)
        : new Response(url.endsWith(".json") ? proof : staging);
    const calls = [];
    await stagingArchive(pin, {
      token: "",
      fetchImpl,
      run: (_command, args) => calls.push(args),
    });
    const [args] = calls;
    assert.equal(
      args[args.indexOf("--signer-workflow") + 1],
      `${repository}/.github/workflows/${unifiedSigner}`,
    );
    assert.equal(args[args.indexOf("--source-ref") + 1], tag);
    assert.equal(args[args.indexOf("--source-digest") + 1], commit);
    await assert.rejects(
      stagingArchive(
        { ...pin, ...unifiedPin({ ref: "refs/heads/main" }) },
        { token: "", fetchImpl, run: () => assert.fail("must not verify") },
      ),
      /production publication identity/,
    );
  });
});

// A unified original derived from the committed one: same trust, runtime and
// source, but the protocol comes from npm at the SDK's version. The root pins
// the SDK original and the protocol, UI and i18n at that version; apps/import
// takes the SDK from the workspace catalog.
async function unifiedFixture(context) {
  const root = await realpath(
    await mkdtemp(join(repoRoot, "node_modules/tasknotes-unified-")),
  );
  context.after(() => rm(root, { recursive: true, force: true }));
  await cp(join(repoRoot, "config"), join(root, "config"), {
    recursive: true,
  });
  const committed = await productionPin(repoRoot);
  const v = /^\d+\.\d+\.\d+$/.test(committed.pin.version)
    ? committed.pin.version
    : version;
  const source = committed.pin.sourceCommit;
  const unpack = join(root, "unpack");
  await mkdir(unpack);
  execFileSync("tar", ["-xzf", "-", "-C", unpack], {
    input: committed.bytes,
    maxBuffer: 64 * 1024 * 1024,
  });
  const manifestPath = join(unpack, "package/package.json");
  const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
  manifest.version = v;
  manifest.dependencies = { ...manifest.dependencies, [protocolPackage]: v };
  delete manifest.bundleDependencies;
  delete manifest.bundledDependencies;
  manifest.mdbaseRelease = { commit: source, candidate: `${v}-rc.1` };
  await writeFile(manifestPath, JSON.stringify(manifest, null, 2));
  await rm(join(unpack, "package/vendor"), { recursive: true, force: true });
  await rm(join(unpack, "package/node_modules"), {
    recursive: true,
    force: true,
  });
  const bytes = execFileSync("tar", ["-czf", "-", "-C", unpack, "package"], {
    maxBuffer: 64 * 1024 * 1024,
  });
  await rm(unpack, { recursive: true, force: true });
  const artifact = `sdk-${source.slice(0, 8)}-production-${v}.tgz`;
  const spec = `file:vendor/${artifact}`;
  const pin = {
    ...committed.pin,
    artifact,
    version: v,
    bytes: bytes.length,
    sha256: sha(bytes),
    sri: sri(bytes),
    bundledDependencies: [],
    publication: {
      ...committed.pin.publication,
      workflow: `.github/workflows/${unifiedSigner}`,
      ref: `refs/tags/v${v}`,
      npm: `@mdbase-dev/sdk@${v}`,
      integrity: sri(bytes),
      tarball: `https://registry.npmjs.org/@mdbase-dev/sdk/-/sdk-${v}.tgz`,
      attestations: `https://registry.npmjs.org/-/npm/v1/attestations/@mdbase-dev%2fsdk@${v}`,
    },
  };
  await mkdir(join(root, "vendor"), { recursive: true });
  await writeFile(join(root, "vendor", artifact), bytes);
  await writeFile(
    join(root, "vendor", `sdk-production-${v}.json`),
    JSON.stringify(pin, null, 2),
  );
  const pack = async (name) => {
    const directory = join(root, "pack", name, "package");
    await mkdir(directory, { recursive: true });
    await writeFile(
      join(directory, "package.json"),
      JSON.stringify({ name, version: v }),
    );
    await writeFile(
      join(directory, "index.js"),
      `export const name = ${JSON.stringify(name)};\n`,
    );
    return execFileSync("tar", [
      "-czf",
      "-",
      "-C",
      join(directory, ".."),
      "package",
    ]);
  };
  const archives = {};
  for (const name of unifiedMembers) archives[name] = await pack(name);
  await rm(join(root, "pack"), { recursive: true, force: true });
  const rootDependencies = {
    [protocolPackage]: v,
    "@mdbase-dev/i18n": v,
    "@mdbase-dev/sdk": spec,
    "@mdbase-dev/ui": v,
  };
  await writeFile(
    join(root, "package.json"),
    JSON.stringify(
      { name: "fixture", dependencies: rootDependencies },
      null,
      2,
    ),
  );
  await mkdir(join(root, "apps/import"), { recursive: true });
  await writeFile(
    join(root, "apps/import/package.json"),
    JSON.stringify({ dependencies: { "@mdbase-dev/sdk": "catalog:" } }),
  );
  const importer = (name, specifier, resolved = specifier) =>
    `      '${name}':\n        specifier: ${specifier}\n        version: ${resolved}\n`;
  const lock =
    `lockfileVersion: '9.0'\n\nimporters:\n\n  .:\n    dependencies:\n` +
    importer(protocolPackage, v) +
    importer("@mdbase-dev/i18n", v) +
    importer("@mdbase-dev/sdk", spec) +
    importer("@mdbase-dev/ui", v, `${v}(@mdbase-dev/i18n@${v})`) +
    `\n  apps/import:\n    dependencies:\n` +
    importer("@mdbase-dev/sdk", "catalog:", v) +
    `\npackages:\n\n` +
    `  '@mdbase-dev/sdk@${spec}':\n    resolution: {integrity: ${pin.sri}, tarball: ${spec}}\n    version: ${v}\n\n` +
    Object.entries(archives)
      .map(
        ([name, archive]) =>
          `  '${name}@${v}':\n    resolution: {integrity: ${sri(archive)}}\n`,
      )
      .join("\n");
  await writeFile(join(root, "pnpm-lock.yaml"), lock);
  // Installed like pnpm: every root dependency links one extracted original.
  const store = join(root, "node_modules/.pnpm/node_modules");
  for (const [name, archive] of Object.entries({
    ...archives,
    "@mdbase-dev/sdk": bytes,
  })) {
    const installed = join(store, name);
    await mkdir(installed, { recursive: true });
    execFileSync(
      "tar",
      ["-xzf", "-", "--strip-components=1", "-C", installed],
      { input: archive, maxBuffer: 64 * 1024 * 1024 },
    );
    await mkdir(join(root, "node_modules/@mdbase-dev"), { recursive: true });
    await symlink(installed, join(root, "node_modules", name));
  }
  const fetchImpl = async (url) => {
    if (url.includes("/compare/")) return Response.json({ status: "ahead" });
    const name = Object.keys(archives).find(
      (name) =>
        url ===
        `https://registry.npmjs.org/${name}/-/${name.split("/")[1]}-${v}.tgz`,
    );
    assert.ok(name, `unexpected read ${url}`);
    return new Response(archives[name]);
  };
  const authenticated = [];
  const member = async (name, memberPin, integrity) => {
    assert.equal(
      memberPin.publication.workflow,
      `.github/workflows/${unifiedSigner}`,
    );
    if (integrity !== sri(archives[name]))
      throw Error(
        `SDK authentication refusal: ${name} npm version/integrity mismatch`,
      );
    authenticated.push(name);
    return {
      kind: "test-double",
      name,
      version: memberPin.version,
      source: memberPin.sourceCommit,
      integrity,
    };
  };
  const options = {
    target: "production",
    repoRoot: root,
    hashes,
    fetchImpl,
    authenticateNpmMember: member,
    authenticate: async (p) => ({
      kind: "test-double",
      source: p.sourceCommit,
    }),
  };
  return { root, v, pin, archives, options, authenticated, store, lock };
}

describe("unified originals", () => {
  it("binds the unified SDK and every member at one version and compares every installed original", async (t) => {
    const f = await unifiedFixture(t);
    const plan = await loadOriginals({ ...f.options, installed: true });
    assert.deepEqual(f.authenticated.sort(), [...unifiedMembers].sort());
    assert.deepEqual(
      plan.members.map((member) => member.name).sort(),
      [...unifiedMembers].sort(),
    );
    assert.deepEqual(plan.archives.protocol, {
      name: protocolPackage,
      path: `https://registry.npmjs.org/${protocolPackage}/-/connect-protocol-${f.v}.tgz`,
      sha256: sha(f.archives[protocolPackage]),
    });
    assert.equal(
      plan.archives.i18n.sha256,
      sha(f.archives["@mdbase-dev/i18n"]),
    );
    const intake = await sdkIntake(f.root);
    assert.equal(intake.signer, unifiedSigner);
    assert.deepEqual(
      Object.keys(intake.members).sort(),
      [...unifiedMembers].sort(),
    );
    // An installed protocol that is not the authenticated release refuses.
    await writeFile(
      join(f.store, protocolPackage, "index.js"),
      "export const tampered = 1;\n",
    );
    await assert.rejects(
      compareInstalled(f.root, plan.archives, {
        fetchImpl: f.options.fetchImpl,
      }),
      /installed originals differ: \.\/@mdbase-dev\/connect-protocol/,
    );
  });

  it("refuses a member at another version, a moved lock integrity and member bytes that differ from the release", async (t) => {
    const f = await unifiedFixture(t);
    const path = join(f.root, "package.json");
    const before = await readFile(path, "utf8");
    for (const name of unifiedMembers) {
      const pkg = JSON.parse(before);
      pkg.dependencies[name] = "0.9.9";
      await writeFile(path, JSON.stringify(pkg));
      await assert.rejects(
        loadOriginals(f.options),
        new RegExp(`${name} must be pinned at the SDK release version`),
      );
      await assert.rejects(
        sdkIntake(f.root),
        /must be pinned at the SDK release version/,
      );
    }
    await writeFile(path, before);
    const lockPath = join(f.root, "pnpm-lock.yaml");
    for (const name of unifiedMembers) {
      await writeFile(
        lockPath,
        f.lock.replace(sri(f.archives[name]), "sha512-moved"),
      );
      await assert.rejects(
        loadOriginals(f.options),
        /integrity mismatch/,
        name,
      );
    }
    await writeFile(
      lockPath,
      f.lock.replace(
        `  '${protocolPackage}@${f.v}':\n`,
        `  '${protocolPackage}@0.9.9':\n`,
      ),
    );
    await assert.rejects(
      sdkIntake(f.root),
      /frozen @mdbase-dev\/connect-protocol@[\d.]+ integrity required/,
    );
    await writeFile(lockPath, f.lock);
    for (const name of [protocolPackage, "@mdbase-dev/i18n"])
      await assert.rejects(
        loadOriginals({
          ...f.options,
          fetchImpl: async (url) =>
            url.includes(`/${name.split("/")[1]}-`)
              ? new Response("other")
              : f.options.fetchImpl(url),
        }),
        new RegExp(`${name} archive`),
      );
    // An installed protocol at another release refuses offline.
    await writeFile(
      join(f.store, protocolPackage, "package.json"),
      JSON.stringify({ name: protocolPackage, version: "0.9.9" }),
    );
    await assert.rejects(
      sdkIntake(f.root),
      /installed @mdbase-dev\/connect-protocol version/,
    );
  });

  it("refuses a unified receipt from main, an RC tag or another workflow, and a legacy-shaped archive under a unified receipt", async (t) => {
    const f = await unifiedFixture(t);
    const path = join(f.root, "vendor", `sdk-production-${f.v}.json`);
    for (const changed of [
      { ref: "refs/heads/main" },
      { ref: `refs/tags/v${f.v}-rc.1` },
      { ref: `refs/tags/sdk-v${f.v}` },
      { workflow: ".github/workflows/release.yml" },
    ]) {
      await writeFile(
        path,
        JSON.stringify({
          ...f.pin,
          publication: { ...f.pin.publication, ...changed },
        }),
      );
      await assert.rejects(
        productionPin(f.root),
        /production publication identity/,
        JSON.stringify(changed),
      );
    }
    await writeFile(path, JSON.stringify(f.pin));
    assert.throws(
      () =>
        assertUnifiedSdk(
          { dependencies: {}, bundleDependencies: [protocolPackage] },
          f.pin,
        ),
      /protocol at its own version/,
    );
    assert.throws(
      () =>
        assertUnifiedSdk(
          {
            dependencies: { [protocolPackage]: f.v },
            bundleDependencies: [protocolPackage],
          },
          f.pin,
        ),
      /bundle nothing/,
    );
    assert.throws(
      () =>
        assertUnifiedSdk({ dependencies: { [protocolPackage]: f.v } }, f.pin),
      /release record/,
    );
    assert.throws(
      () => lockedIntegrity(f.lock, "@mdbase-dev/i18n", "0.9.9"),
      /frozen @mdbase-dev\/i18n@0.9.9 integrity required/,
    );
  });
});

it("the committed production pin passes the offline intake under its own signer", async () => {
  const intake = await sdkIntake(repoRoot);
  assert.ok([legacySigner, unifiedSigner].includes(intake.signer));
  assert.deepEqual(
    Object.keys(intake.members).sort(),
    intake.signer === unifiedSigner ? [...unifiedMembers].sort() : [],
  );
});

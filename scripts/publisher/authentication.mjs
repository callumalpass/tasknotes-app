// Authenticate data before installing or executing any application dependencies.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { provenSource } from "./sdk-provenance.mjs";
import { sdkReleaseIsPrerelease } from "./sdk-version.mjs";
import {
  pinSigner,
  repository,
  signerIdentity,
  unifiedRelease,
  unifiedSigner,
} from "./sdk-signer.mjs";
const need = (ok, message) => {
  if (!ok) throw Error("SDK authentication refusal: " + message);
};
// The committed receipt selects the signer: legacy originals or the unified publisher's exact tag.
const signerOf = (pin) => {
  const workflow = pinSigner(pin);
  need(workflow, "production publication identity");
  return workflow;
};
// A beta pin's GitHub release is a prerelease; a plain version's is not.
function exactRelease(release, tag) {
  const prerelease = sdkReleaseIsPrerelease(tag.slice("sdk-v".length));
  need(
    tag.startsWith("sdk-v") &&
      prerelease !== undefined &&
      release.tag_name === tag &&
      release.prerelease === prerelease &&
      release.draft === false,
    prerelease === false
      ? "exact SDK release required"
      : "exact SDK prerelease required",
  );
}
const retryable = (status) =>
  status === 403 || status === 408 || status === 429 || status >= 500;
// Authentication judges the bytes, so repeating a public read cannot weaken it.
export async function publicBytes(
  url,
  fetchImpl = fetch,
  delays = [5000, 20000, 60000, 120000],
  headers = {},
) {
  for (const delay of [...delays, null]) {
    let status = "no response";
    try {
      const response = await fetchImpl(url, {
        redirect: "follow",
        signal: AbortSignal.timeout(30000),
        headers,
      });
      if (response.ok) return Buffer.from(await response.arrayBuffer());
      status = response.status;
      need(retryable(status), `public artifact unavailable (${status})`);
    } catch (error) {
      if (String(error.message).startsWith("SDK authentication refusal"))
        throw error;
    }
    need(delay !== null, `public artifact unavailable (${status})`);
    await new Promise((resolve) => setTimeout(resolve, delay));
  }
}
function releaseAsset(release, tag, name) {
  const matches = release.assets?.filter((asset) => asset.name === name) ?? [];
  need(
    matches.length === 1 &&
      /^sha256:[a-f0-9]{64}$/.test(matches[0].digest ?? ""),
    "release asset digest required",
  );
  need(
    matches[0].browser_download_url ===
      `https://github.com/${repository}/releases/download/${tag}/${name}`,
    "release asset URL mismatch",
  );
  return matches[0];
}
async function assetBytes(asset, fetchImpl, token) {
  if (!token) return publicBytes(asset.browser_download_url, fetchImpl);
  need(
    Number.isSafeInteger(asset.id) && asset.id > 0,
    "release asset URL mismatch",
  );
  return publicBytes(
    `https://api.github.com/repos/${repository}/releases/assets/${asset.id}`,
    fetchImpl,
    undefined,
    { accept: "application/octet-stream", authorization: `Bearer ${token}` },
  );
}
export async function archiveBytes(
  url,
  fetchImpl = fetch,
  token = process.env.GITHUB_TOKEN,
) {
  const prefix = `https://github.com/${repository}/releases/download/`;
  if (!token || !url.startsWith(prefix)) return publicBytes(url, fetchImpl);
  const match =
    /^(sdk-v[\w.-]+)\/(sdk-staging\.tgz(?:\.sigstore\.json)?)$/.exec(
      url.slice(prefix.length),
    );
  need(match, "release asset URL mismatch");
  const [, tag, name] = match;
  const release = JSON.parse(
    await publicBytes(
      `https://api.github.com/repos/${repository}/releases/tags/${tag}`,
      fetchImpl,
      undefined,
      { authorization: `Bearer ${token}` },
    ),
  );
  exactRelease(release, tag);
  return assetBytes(releaseAsset(release, tag, name), fetchImpl, token);
}
export async function authenticateProduction(
  pin,
  bytes,
  { fetchImpl = fetch, prove = provenSource } = {},
) {
  const workflow = signerOf(pin);
  const url = `https://registry.npmjs.org/@mdbase-dev/sdk/${pin.version}`;
  const entry = JSON.parse(await publicBytes(url, fetchImpl));
  const sri = "sha512-" + createHash("sha512").update(bytes).digest("base64");
  need(
    entry.name === "@mdbase-dev/sdk" &&
      entry.version === pin.version &&
      entry.dist?.integrity === sri &&
      pin.sri === sri,
    "exact npm version/archive integrity mismatch",
  );
  if (workflow === unifiedSigner)
    need(
      unifiedRelease(entry, pin.version, pin.sourceCommit),
      "unified release record mismatch",
    );
  const source = await prove("@mdbase-dev/sdk", {
    version: pin.version,
    entry,
    workflow,
  });
  need(
    source.commit === pin.sourceCommit &&
      source.identity === signerIdentity(workflow, pin.publication.ref),
    "npm provenance source mismatch",
  );
  return {
    kind: "npm-provenance",
    version: pin.version,
    source: source.commit,
    signer: workflow,
  };
}
// A unified SDK's protocol, UI and i18n are npm packages from the same signed
// tag run and source, at the SDK's version and the lock's integrity.
export async function authenticateMember(
  name,
  pin,
  integrity,
  { fetchImpl = fetch, prove = provenSource } = {},
) {
  need(
    signerOf(pin) === unifiedSigner,
    "only a unified SDK release has npm members",
  );
  const entry = JSON.parse(
    await publicBytes(
      `https://registry.npmjs.org/${name}/${pin.version}`,
      fetchImpl,
    ),
  );
  need(
    entry.name === name &&
      entry.version === pin.version &&
      entry.dist?.integrity === integrity,
    `${name} npm version/integrity mismatch`,
  );
  need(
    unifiedRelease(entry, pin.version, pin.sourceCommit),
    `${name} release record mismatch`,
  );
  const source = await prove(name, {
    version: pin.version,
    entry,
    workflow: unifiedSigner,
  });
  need(
    source.commit === pin.sourceCommit &&
      source.identity === signerIdentity(unifiedSigner, pin.publication.ref),
    `${name} npm provenance source mismatch`,
  );
  return {
    kind: "npm-provenance",
    name,
    version: pin.version,
    source: source.commit,
    integrity,
  };
}
export async function stagingArchive(
  pin,
  {
    fetchImpl = fetch,
    run = execFileSync,
    token = process.env.GITHUB_TOKEN,
  } = {},
) {
  // The staging original must be signed by the same workflow, ref and source as the production SDK.
  const workflow = signerOf(pin);
  const tag = `sdk-v${pin.version}`;
  const api = token ? { authorization: `Bearer ${token}` } : {};
  const release = JSON.parse(
    await publicBytes(
      `https://api.github.com/repos/${repository}/releases/tags/${tag}`,
      fetchImpl,
      undefined,
      api,
    ),
  );
  exactRelease(release, tag);
  const archive = releaseAsset(release, tag, "sdk-staging.tgz"),
    bundle = releaseAsset(release, tag, "sdk-staging.tgz.sigstore.json");
  const download = async (a) => {
    const bytes = await assetBytes(a, fetchImpl, token);
    need(
      "sha256:" + createHash("sha256").update(bytes).digest("hex") === a.digest,
      "staging release archive/bundle digest mismatch",
    );
    return bytes;
  };
  const bytes = await download(archive),
    proof = await download(bundle);
  const directory = await mkdtemp(join(tmpdir(), "editor-sdk-auth-"));
  try {
    const path = join(directory, "sdk-staging.tgz"),
      bundlePath = path + ".sigstore.json";
    await writeFile(path, bytes);
    await writeFile(bundlePath, proof);
    run(
      "gh",
      [
        "attestation",
        "verify",
        path,
        "--bundle",
        bundlePath,
        "--repo",
        repository,
        "--signer-workflow",
        `${repository}/.github/workflows/${workflow}`,
        "--source-ref",
        pin.publication.ref,
        "--source-digest",
        pin.sourceCommit,
      ],
      { stdio: ["ignore", "pipe", "pipe"] },
    );
  } catch (error) {
    const reason =
      error.code === "ENOENT"
        ? "gh executable unavailable"
        : "verification failed";
    throw Error("SDK authentication refusal: staging attestation " + reason, {
      cause: error,
    });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
  return {
    bytes,
    path: archive.browser_download_url,
    authentication: {
      kind: "github-attestation",
      version: pin.version,
      source: pin.sourceCommit,
      sha256: archive.digest.slice(7),
    },
  };
}

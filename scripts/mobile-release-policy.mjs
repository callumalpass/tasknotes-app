import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { provenSource } from "./publisher/sdk-provenance.mjs";
import {
  pinSigner,
  protocolPackage,
  signerIdentity,
  unifiedMembers,
  unifiedRelease,
  unifiedSigner,
} from "./publisher/sdk-signer.mjs";
import { compatible } from "./publisher/compatibility.mjs";
import {
  assertProductionTrustPin,
  assertSdkDependency,
  productionSdkReceipt,
} from "./production-sdk.mjs";
import {
  appendFile,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const REPO = "callumalpass/tasknotes-app";
export const OPS = "mdbase-dev/mdbase-cloud-ops";
export const REQUIRED_CONNECT = "c42d004e3";
export const WORKFLOWS = {
  android: "google-play-production.yml",
  ios: "app-store-submit.yml",
};
export const LINES = {
  android: "tasknotes-google-play",
  ios: "tasknotes-app-store",
};

// The Play publisher's pre-submit recheck only reads (lines, source, SDK,
// review). Its refusal is retained as this bounded receipt so the parent can
// prove no Play write began; download and submit never run after it.
export const RECHECK_REFUSED = "refused-before-write";
const SLUG = /^[a-z0-9-]{1,100}$/;
export function recheckRefusal(reason, sourceRunId) {
  const runId = Number(sourceRunId);
  if (!SLUG.test(reason ?? "") || !Number.isSafeInteger(runId) || runId <= 0)
    return null;
  return { outcome: RECHECK_REFUSED, reason, source_run_id: runId };
}
export function recheckRefusalReason(result, sourceRunId) {
  return result &&
    Object.keys(result).sort().join() === "outcome,reason,source_run_id" &&
    result.outcome === RECHECK_REFUSED &&
    result.source_run_id === sourceRunId &&
    SLUG.test(result.reason ?? "")
    ? result.reason
    : null;
}

export function requirePolicy(condition, reason) {
  if (!condition) throw new Error(reason);
}
// Which evidence read failed, as one of a fixed set of slugs. The store-cd
// receipt may carry it so a stop names the read without any raw detail.
export const FAILED_READS = Object.freeze([
  "run-read",
  "runs-list",
  "jobs-read",
  "artifacts-list",
  "artifact-read",
  "compare-read",
  "policy-read",
  "api-read",
]);
function readKind(path) {
  if (/\/compare\//.test(path)) return "compare-read";
  if (/\/contents\//.test(path)) return "policy-read";
  if (/\/jobs(\?|$)/.test(path)) return "jobs-read";
  if (/\/artifacts(\?|$)/.test(path)) return "artifacts-list";
  if (/\/actions\/runs\/\d+$/.test(path)) return "run-read";
  if (/\/runs(\?|$)/.test(path)) return "runs-list";
  return "api-read";
}
function evidenceUnavailable(read) {
  return Object.assign(new Error("release-evidence-unavailable"), { read });
}
const sleepSync = (delay) =>
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, delay);
export function gh(
  path,
  options = {},
  evidence = false,
  { exec = execFileSync, sleep = sleepSync } = {},
) {
  const env = { ...process.env };
  if (evidence) {
    requirePolicy(env.APP_EVIDENCE_GH_TOKEN, "ops-evidence-token-required");
    env.GH_TOKEN = env.APP_EVIDENCE_GH_TOKEN;
  }
  const args = [
    "api",
    ...(options.pages ? ["--paginate", "--slurp"] : []),
    path,
  ];
  if (options.body) args.push("--method", "POST", "--input", "-");
  // A GET is safe to repeat, so a transient failure (API lag or a transport
  // error) is retried a bounded number of times. A POST (dispatch, cancel) is
  // a write and stays single-shot.
  const attempts = options.body ? 1 : 3;
  for (let attempt = 1; ; attempt++) {
    try {
      return JSON.parse(
        exec("gh", args, {
          encoding: "utf8",
          env,
          input: options.body && JSON.stringify(options.body),
          stdio: ["pipe", "pipe", "pipe"],
          maxBuffer: 16 * 1024 * 1024,
        }),
      );
    } catch {
      if (attempt >= attempts)
        throw options.body
          ? new Error("release-evidence-unavailable")
          : evidenceUnavailable(readKind(path));
      sleep(10000);
    }
  }
}
function gitFile(source, path) {
  requirePolicy(/^[a-f0-9]{40}$/.test(source), "exact-source-required");
  return execFileSync("git", ["show", `${source}:${path}`], {
    maxBuffer: 16 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
  });
}
const jsonFile = (source, path) => JSON.parse(gitFile(source, path));
export function ancestor(repo, older, newer = "main") {
  return ["ahead", "identical"].includes(
    gh(
      `repos/${repo}/compare/${older}...${newer}?per_page=1`,
      {},
      repo !== REPO,
    ).status,
  );
}
function latestExactRun(runs, sha, workflow) {
  const exact = runs
    .filter(
      (r) =>
        r.head_sha === sha &&
        r.event === "push" &&
        r.head_branch === "main" &&
        r.path === `.github/workflows/${workflow}`,
    )
    .sort((a, b) => b.id - a.id || (b.run_attempt ?? 1) - (a.run_attempt ?? 1));
  return exact[0];
}
export function latestExactGreen(runs, sha, workflow) {
  const latest = latestExactRun(runs, sha, workflow);
  return latest?.status === "completed" && latest?.conclusion === "success";
}
export async function artifactJson(
  runId,
  name,
  filename,
  evidenceRepo = REPO,
  evidence = false,
  {
    download = execFileSync,
    wait = (delay) => new Promise((done) => setTimeout(done, delay)),
  } = {},
) {
  const dir = await mkdtemp(join(tmpdir(), "tasknotes-mobile-evidence-"));
  try {
    const env = { ...process.env };
    if (evidence) env.GH_TOKEN = env.APP_EVIDENCE_GH_TOKEN;
    // Downloading is a read, so a transient failure (artifact listing lag or a
    // transport error just after the run completes) is retried a bounded number
    // of times, then reported as the same slug as any other evidence read.
    for (let attempt = 1; ; attempt++) {
      try {
        download(
          "gh",
          [
            "run",
            "download",
            String(runId),
            "--repo",
            evidenceRepo,
            "--name",
            name,
            "--dir",
            dir,
          ],
          {
            env,
            stdio: ["ignore", "pipe", "pipe"],
          },
        );
        break;
      } catch {
        if (attempt >= 3) throw evidenceUnavailable("artifact-read");
        await rm(dir, { recursive: true, force: true });
        await mkdir(dir, { recursive: true });
        await wait(10000);
      }
    }
    return JSON.parse(await readFile(join(dir, filename), "utf8"));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
export async function storeLine(
  platform,
  operation = "status",
  reason = "app-outcome-unknown",
  {
    transport = gh,
    readArtifact = artifactJson,
    wait = (delay) => new Promise((done) => setTimeout(done, delay)),
  } = {},
) {
  requirePolicy(
    LINES[platform] && ["status", "stop"].includes(operation),
    "invalid-store-line",
  );
  const result = transport(
    `repos/${OPS}/actions/workflows/tasknotes-store-line.yml/dispatches`,
    {
      body: {
        ref: "main",
        inputs: {
          store: platform === "android" ? "google-play" : "app-store",
          operation,
          reason,
        },
        return_run_details: true,
      },
    },
    true,
  );
  requirePolicy(
    Number.isSafeInteger(result.workflow_run_id),
    "store-line-dispatch-unknown",
  );
  const id = result.workflow_run_id;
  let consecutiveReadFailures = 0;
  for (let attempt = 0; attempt < 60; attempt++) {
    // A run returned by the dispatch can be briefly unreadable; reading it is
    // safe to repeat, so only a persistent read failure refuses.
    let run;
    try {
      run = transport(`repos/${OPS}/actions/runs/${id}`, {}, true);
    } catch (error) {
      if (++consecutiveReadFailures >= 8) throw error;
      await wait(5000);
      continue;
    }
    consecutiveReadFailures = 0;
    requirePolicy(
      run.path === ".github/workflows/tasknotes-store-line.yml" &&
        run.head_branch === "main" &&
        run.event === "workflow_dispatch" &&
        run.run_attempt === 1,
      "store-line-run-binding-required",
    );
    if (run.status === "completed") {
      requirePolicy(run.conclusion === "success", "store-line-read-failed");
      const state = await readArtifact(
        id,
        "tasknotes-store-line",
        "store-line.json",
        OPS,
        true,
      );
      requirePolicy(
        state.app === LINES[platform] &&
          typeof state.stopped === "boolean" &&
          typeof state.app_stopped === "boolean",
        "store-line-artifact-binding-required",
      );
      return state;
    }
    await wait(5000);
  }
  if (operation === "status") {
    // A status read never writes the line, so a run that never completes (for
    // example one GitHub leaves queued without a job) proves nothing was
    // written. Cancel it best-effort and report a retryable read timeout; a
    // stop whose outcome is unknown must still be reported as unknown.
    try {
      transport(`repos/${OPS}/actions/runs/${id}/cancel`, { body: {} }, true);
    } catch {
      // The read timeout stands whether or not the cancel lands.
    }
    throw new Error("store-line-read-timeout");
  }
  throw new Error("store-line-outcome-unknown");
}

export async function assertLinesOpen(platform, readLine = storeLine) {
  const state = await readLine(platform);
  requirePolicy(state.stopped === false, "store-line-stopped");
  requirePolicy(state.app_stopped === false, "app-line-stopped");
}

export function requiredChecks(platform, transport = gh) {
  requirePolicy(LINES[platform], "invalid-store-platform");
  const file = transport(
    `repos/${OPS}/contents/config/client-apps.json?ref=main`,
    {},
    true,
  );
  requirePolicy(
    file.encoding === "base64" && file.size <= 262144,
    "store-check-policy-required",
  );
  const clients = JSON.parse(
    Buffer.from(file.content, "base64").toString("utf8"),
  );
  const target = LINES[platform].replace("tasknotes-", "");
  const checks = clients.find((client) => client.repository === REPO)
    ?.store_checks?.[target];
  requirePolicy(
    Array.isArray(checks) &&
      checks.every(
        (check) => check && /^[A-Za-z0-9_-]+\.yml$/.test(check.workflow),
      ) &&
      checks.some((check) => check.workflow === "ci.yml") &&
      checks.length === new Set(checks.map((check) => check.workflow)).size &&
      checks.every(
        (check) =>
          !Object.hasOwn(check, "jobs") ||
          (Array.isArray(check.jobs) &&
            check.jobs.length > 0 &&
            check.jobs.every(
              (job) => typeof job === "string" && job.length > 0,
            ) &&
            check.jobs.length === new Set(check.jobs).size),
      ),
    "store-check-policy-required",
  );
  return checks;
}

export function qualifyChecks(source, platform, transport = gh) {
  for (const check of requiredChecks(platform, transport)) {
    const ci = check.workflow;
    const runs = transport(
      `repos/${REPO}/actions/workflows/${ci}/runs?head_sha=${source}&branch=main&event=push&per_page=100`,
    ).workflow_runs;
    requirePolicy(latestExactGreen(runs, source, ci), "exact-main-ci-required");
    if (check.jobs) {
      const latest = latestExactRun(runs, source, ci);
      const attempt = latest.run_attempt ?? 1;
      const jobs = transport(
        `repos/${REPO}/actions/runs/${latest.id}/attempts/${attempt}/jobs?per_page=100`,
      ).jobs;
      requirePolicy(
        check.jobs.every((name) => {
          const matches = jobs.filter((job) => job.name === name);
          return (
            matches.length === 1 &&
            matches[0].run_id === latest.id &&
            matches[0].run_attempt === attempt &&
            matches[0].status === "completed" &&
            matches[0].conclusion === "success"
          );
        }),
        "exact-main-ci-required",
      );
    }
  }
}

export async function qualifyCommit(source, platform) {
  requirePolicy(ancestor(REPO, source), "source-not-on-main");
  qualifyChecks(source, platform);
  const pkg = jsonFile(source, "package.json");
  const trust = assertProductionTrustPin(
    jsonFile(source, "vendor/production-trust.pin.json"),
  );
  // The receipt follows the manifest's committed original, as in the web intake.
  let receipt;
  try {
    receipt = productionSdkReceipt(pkg).receipt;
  } catch {
    requirePolicy(false, "production-sdk-pin-required");
  }
  const pin = jsonFile(source, `vendor/${receipt}`);
  requirePolicy(
    /^[\w.-]+\.tgz$/.test(pin.artifact ?? ""),
    "production-sdk-archive-required",
  );
  const archive = gitFile(source, `vendor/${pin.artifact}`);
  assertSdkDependency(trust, pin, pkg, archive);
  requirePolicy(
    pin.publication?.integrity ===
      "sha512-" + createHash("sha512").update(archive).digest("base64"),
    "sdk-publication-integrity-mismatch",
  );
  // Legacy originals or the unified publisher from exactly refs/tags/v<version>.
  const signer = pinSigner(pin);
  requirePolicy(signer, "sdk-signer-not-accepted");
  const authenticated = await provenSource("@mdbase-dev/sdk", {
    version: pin.version,
    workflow: signer,
    entry: { dist: { integrity: pin.publication.integrity } },
  });
  requirePolicy(
    authenticated.commit === pin.sourceCommit &&
      authenticated.identity === signerIdentity(signer, pin.publication.ref),
    "authenticated-sdk-producer-mismatch",
  );
  if (signer === unifiedSigner) {
    // A unified stable names its own candidate and source, takes the protocol
    // from npm at its version, and moves the app's protocol, UI and i18n with it.
    const manifest = JSON.parse(
      execFileSync("tar", ["-xzOf", "-", "package/package.json"], {
        input: archive,
        encoding: "utf8",
        maxBuffer: 1048576,
        stdio: ["pipe", "pipe", "pipe"],
      }),
    );
    requirePolicy(
      unifiedRelease(manifest, pin.version, pin.sourceCommit) &&
        manifest.dependencies?.[protocolPackage] === pin.version &&
        !manifest.bundleDependencies?.length &&
        !manifest.bundledDependencies?.length,
      "unified-sdk-release-mismatch",
    );
    requirePolicy(
      unifiedMembers.every((name) => pkg.dependencies?.[name] === pin.version),
      "unified-sdk-members-mismatch",
    );
  }
  const embedded = JSON.parse(
    execFileSync("tar", ["-xzOf", "-", "package/dist/native/provenance.json"], {
      input: archive,
      encoding: "utf8",
      maxBuffer: 65536,
      stdio: ["pipe", "pipe", "pipe"],
    }),
  );
  requirePolicy(
    embedded.schema === "mdbase-sdk/npm-publication/1" &&
      embedded.environment === "production" &&
      embedded.commit === pin.sourceCommit,
    "embedded-sdk-producer-mismatch",
  );
  requirePolicy(
    pin.environment === "production" &&
      pin.publication?.repository === "mdbase-dev/mdbase-connect" &&
      pin.publication?.workflow === `.github/workflows/${signer}` &&
      /^[a-f0-9]{40}$/.test(pin.sourceCommit ?? "") &&
      ancestor("mdbase-dev/mdbase-connect", REQUIRED_CONNECT, pin.sourceCommit),
    "required-connect-sdk-ancestry-missing",
  );
  // A candidate may not silently rotate the approved production trust asset.
  const approved = JSON.parse(
    await readFile("vendor/production-trust.pin.json", "utf8"),
  );
  requirePolicy(
    trust.trustAssetSha256 === approved.trustAssetSha256 &&
      pin.trust?.sha256 === approved.trustAssetSha256,
    "trust-change-needs-owner",
  );
  return { ...pkg, producer: pin.sourceCommit };
}

// Reads the dispatched source build run. Its identity must match on every read
// and refuses at once. Just after the run completes, a read can still see it
// unfinished, so only that state is re-read a bounded number of times.
export async function readSourceRun(
  platform,
  sourceRunId,
  {
    transport = gh,
    wait = (delay) => new Promise((done) => setTimeout(done, delay)),
  } = {},
) {
  const expected = platform === "android" ? "android.yml" : "ios-release.yml";
  for (let attempt = 1; ; attempt++) {
    const run = transport(`repos/${REPO}/actions/runs/${sourceRunId}`);
    requirePolicy(
      run.path === `.github/workflows/${expected}` &&
        run.repository?.full_name === REPO &&
        run.head_repository?.full_name === REPO &&
        run.run_attempt === 1 &&
        run.event === "workflow_dispatch" &&
        run.head_branch === "main" &&
        /^[a-f0-9]{40}$/.test(run.head_sha),
      "trusted-successful-source-run-required",
    );
    const succeeded =
      run.status === "completed" && run.conclusion === "success";
    if (succeeded) return run;
    requirePolicy(attempt < 3, "trusted-successful-source-run-required");
    await wait(10000);
  }
}
export async function qualifySource(platform, sourceRunId) {
  requirePolicy(
    WORKFLOWS[platform] && /^[1-9]\d*$/.test(String(sourceRunId)),
    "source-run-required",
  );
  const run = await readSourceRun(platform, sourceRunId);
  const binding = await artifactJson(
    sourceRunId,
    `mobile-build-source-${platform}`,
    "mobile-build-source.json",
  );
  requirePolicy(
    binding.runId === run.id &&
      binding.platform === platform &&
      /^[a-f0-9]{40}$/.test(binding.source),
    "build-source-binding-required",
  );
  const source = binding.source;
  const pkg = await qualifyCommit(source, platform);
  requirePolicy(
    /^\d+\.\d+\.\d+$/.test(binding.version) && binding.build === run.run_number,
    "build-version-binding-required",
  );
  const artifacts = gh(
    `repos/${REPO}/actions/runs/${sourceRunId}/artifacts?per_page=100`,
  ).artifacts;
  const builds = artifacts.filter(
    (a) =>
      !a.expired &&
      (platform === "android"
        ? a.name === `tasknotes-android-${source}`
        : /^tasknotes-ios-\d+\.\d+\.\d+-\d+$/.test(a.name)),
  );
  requirePolicy(builds.length === 1, "unique-signed-build-artifact-required");
  const artifact = builds[0];
  requirePolicy(
    /^sha256:[a-f0-9]{64}$/.test(artifact.digest ?? ""),
    "signed-artifact-digest-required",
  );
  if (platform === "ios") {
    requirePolicy(
      artifact.name === `tasknotes-ios-${binding.version}-${run.run_number}`,
      "ios-version-build-mismatch",
    );
    const jobs = gh(
      `repos/${REPO}/actions/runs/${sourceRunId}/attempts/${run.run_attempt}/jobs?per_page=100`,
    ).jobs;
    const uploads = jobs
      .flatMap((j) => j.steps ?? [])
      .filter((s) => s.name === "Upload to TestFlight");
    requirePolicy(
      uploads.length === 1 && uploads[0].conclusion === "success",
      "testflight-upload-required",
    );
  }
  return {
    source,
    sourceRunId: run.id,
    version: binding.version,
    build: run.run_number,
    artifactDigest: artifact.digest,
    artifactName: artifact.name,
    producer: pkg.producer,
  };
}

async function main() {
  const platform = process.argv[2];
  requirePolicy(
    process.env.GITHUB_REPOSITORY === REPO &&
      process.env.GITHUB_REF === "refs/heads/main" &&
      process.env.GITHUB_RUN_ATTEMPT === "1" &&
      process.env.GITHUB_EVENT_NAME === "workflow_dispatch" &&
      process.env.GITHUB_WORKFLOW_REF ===
        `${REPO}/.github/workflows/${WORKFLOWS[platform]}@refs/heads/main`,
    "protected-first-attempt-store-context-required",
  );
  await assertLinesOpen(platform);
  const source = await qualifySource(platform, process.env.SOURCE_RUN_ID);
  if (
    !(await compatible(source.producer, {
      token: process.env.APP_EVIDENCE_GH_TOKEN,
    }))
  ) {
    await writeFile(
      "store-target-result.json",
      JSON.stringify({
        outcome: "production-contract-wait",
        source: source.source,
      }) + "\n",
    );
    await appendFile(process.env.GITHUB_ENV, "STORE_PENDING=true\n");
    return;
  }
  let block;
  if (platform === "android") {
    const { readPlayStatus, playReviewBlock } =
      await import("./store-status.mjs");
    const status = await readPlayStatus(
      process.env.GOOGLE_PLAY_SERVICE_ACCOUNT_JSON_BASE64,
    );
    block = playReviewBlock(status);
  } else {
    const { readAppleLive } = await import("./store-status.mjs");
    const { createStatusClient } = await import("./app-store-status.mjs");
    const { appleQueueBlock } = await import("./store-cd.mjs");
    const status = await readAppleLive(
      createStatusClient({
        keyId: process.env.APP_STORE_PUBLISH_KEY_ID,
        issuerId: process.env.APP_STORE_PUBLISH_ISSUER_ID,
        privateKey: Buffer.from(
          process.env.APP_STORE_PUBLISH_PRIVATE_KEY_BASE64 ?? "",
          "base64",
        ).toString("utf8"),
      }),
    );
    block = appleQueueBlock(status.versions);
  }
  if (block === "earlier-store-version-in-flight") {
    await writeFile(
      "store-target-result.json",
      JSON.stringify({ outcome: "pending-review", source: source.source }) +
        "\n",
    );
    await appendFile(process.env.GITHUB_ENV, "STORE_PENDING=true\n");
    return;
  }
  requirePolicy(!block, block);
  await writeFile(
    "mobile-release-qualified.json",
    JSON.stringify(source, null, 2) + "\n",
  );
}
if (
  process.argv[1] &&
  fileURLToPath(import.meta.url) === resolve(process.argv[1])
)
  main().catch(async (error) => {
    // Only fixed policy reasons; never command stderr or store response bodies.
    const reason = /^[a-z0-9-]+$/.test(error.message)
      ? error.message
      : "release-evidence-unavailable";
    console.error(`Mobile publication refused: ${reason}`);
    process.exitCode = 1;
    const receipt =
      process.argv[2] === "android" &&
      recheckRefusal(reason, process.env.SOURCE_RUN_ID);
    if (receipt)
      await writeFile(
        "store-target-result.json",
        JSON.stringify(receipt) + "\n",
      ).catch(() => {});
  });

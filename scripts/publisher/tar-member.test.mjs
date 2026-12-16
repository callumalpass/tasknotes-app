import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { readTarMember } from "../lib/tar-member.mjs";

const large = Buffer.alloc(8 * 1024 * 1024, 1);
async function fakeTar(t, script) {
  const bin = await mkdtemp(join(tmpdir(), "tar-member-"));
  t.after(() => rm(bin, { recursive: true, force: true }));
  await writeFile(join(bin, "tar"), `#!/bin/sh\n${script}\n`);
  await chmod(join(bin, "tar"), 0o755);
  return { env: { PATH: bin } };
}

test("reads the exact member and refuses a missing one", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "tar-member-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, "package"));
  await writeFile(join(root, "package/a.txt"), "exact bytes");
  const archive = execFileSync("tar", ["-czf", "-", "-C", root, "package"]);
  assert.equal(
    readTarMember(archive, "package/a.txt").toString(),
    "exact bytes",
  );
  assert.throws(() => readTarMember(archive, "package/none"), /unreadable/);
});

test("accepts a tar that finishes before reading all its input", async (t) => {
  const options = await fakeTar(t, "echo member");
  assert.equal(readTarMember(large, "x", options).toString(), "member\n");
});

test("refuses a tar that stops early with a failure", async (t) => {
  const options = await fakeTar(t, "echo partial; exit 1");
  assert.throws(() => readTarMember(large, "x", options));
});

test("refuses output over the limit", async (t) => {
  const options = await fakeTar(t, "echo too-much-output");
  assert.throws(() => readTarMember(large, "x", { ...options, maxBuffer: 4 }));
});

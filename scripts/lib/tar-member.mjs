import { spawnSync } from "node:child_process";

// Read one member of a gzipped archive held in memory. bsdtar (macOS) exits as
// soon as it has the member, so Node can report EPIPE for the input it never
// read. Only that, with a clean exit, counts as success.
export function readTarMember(archive, path, options = {}) {
  const result = spawnSync("tar", ["-xzOf", "-", path], {
    stdio: ["pipe", "pipe", "pipe"],
    ...options,
    input: archive,
  });
  if (result.error && !(result.error.code === "EPIPE" && result.status === 0))
    throw result.error;
  if (result.status !== 0) throw new Error("archive member unreadable");
  return result.stdout;
}

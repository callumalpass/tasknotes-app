import assert from "node:assert/strict";
import { it } from "node:test";
import { verifyProvenanceBundle } from "./sdk-provenance.mjs";

const failure = (code) => Object.assign(Error("refused"), { code });
async function attempt(outcomes) {
  const pauses = [];
  let calls = 0;
  const verify = async () => {
    const error = outcomes[calls++];
    if (error) throw error;
  };
  const result = await verifyProvenanceBundle(
    {},
    { identity: "identity" },
    verify,
    async (ms) => pauses.push(ms),
  ).then(
    () => "verified",
    (error) => error.code,
  );
  return { result, calls, pauses };
}

it("repeats verification when Sigstore's trust metadata could not be read", async () => {
  assert.deepEqual(
    await attempt([
      failure("TUF_REFRESH_METADATA_ERROR"),
      failure("TUF_FIND_TARGET_ERROR"),
    ]),
    { result: "verified", calls: 3, pauses: [2000, 5000] },
  );
});

it("still refuses when the trust metadata stays unreadable", async () => {
  const unread = failure("TUF_REFRESH_METADATA_ERROR");
  assert.deepEqual(await attempt([unread, unread, unread, unread]), {
    result: "TUF_REFRESH_METADATA_ERROR",
    calls: 3,
    pauses: [2000, 5000],
  });
});

it("never repeats a refused signature or identity", async () => {
  for (const code of ["UNTRUSTED_SIGNER_ERROR", "SIGNATURE_ERROR", undefined])
    assert.deepEqual(await attempt([failure(code)]), {
      result: code,
      calls: 1,
      pauses: [],
    });
});

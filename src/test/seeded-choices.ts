/** Fixed 32-bit LCG so a test's printed seed and step reproduce its choices. */
export function seededChoices(seed: number) {
  let state = seed;
  return (size: number) => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return Math.floor((state / 2 ** 32) * size);
  };
}

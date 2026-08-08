// Staleness gate for tokened fs_list calls (tree.js). Every listing gets a
// monotonically increasing token; a response only applies while its token is
// still the newest issued for that path *and* the generation it was issued
// under is still current. Switching anchors bumps the generation, so a slow
// listing from the previous root can never paint into the new tree — the
// same protocol the backend mirrors with its {stale:true} short-circuit.

export function makeTokenGate() {
  let counter = 0;
  let gen = 0;
  let newest = new Map(); // key -> newest token issued

  return {
    /// Issue a token for one call. `current()` answers "may this call's
    /// response still be applied?" at completion time.
    issue(key) {
      const token = ++counter;
      const issuedGen = gen;
      newest.set(key, token);
      return {
        token,
        current: () => gen === issuedGen && newest.get(key) === token,
      };
    },
    /// Invalidate everything in flight (anchor/root switch).
    bump() {
      gen++;
      newest = new Map();
    },
  };
}

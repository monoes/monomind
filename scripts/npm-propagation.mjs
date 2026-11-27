/**
 * How long to wait for npm to serve a version, used by check-published-pins.mjs
 * and check-release-attestations.mjs.
 *
 * A successful publish is not visible at once. The standard wait (~8.5 minutes)
 * comes from measurement: 90s blocked a correct 2.11.12 publish whose CLI took
 * 225s. The 2.29.6 run then saw npm take over 10 minutes, so a version the
 * release run has itself just published gets ~26 (#856). Any other absent
 * version is a real failure and keeps the standard wait.
 */

/** Seconds slept before each registry lookup. */
export const STANDARD_BACKOFF = [0, 5, 10, 15, 30, 30, 60, 60, 90, 90, 120];
export const JUST_PUBLISHED_BACKOFF = [...STANDARD_BACKOFF, ...Array(9).fill(120)];

/** MONOMIND_JUST_PUBLISHED: space-separated `name@version`. */
export function parseJustPublished(value) {
  return new Set((value ?? '').split(/\s+/).filter(Boolean));
}

/** The whole wait of a schedule, in whole minutes. */
export const minutes = (backoff) => Math.floor(backoff.reduce((a, b) => a + b, 0) / 60);

/** Sleep without pulling in a timer: the release checks are entirely synchronous. */
export const sleepSeconds = (s) =>
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, s * 1000);

/**
 * Waits until every pin ({name, version}) is served. All pins share one clock,
 * so the whole call is bounded by the longest budget, and it returns as soon as
 * any pin runs out of its own. `fetchVersions(name)` returns a Set, null (no
 * such package) or false (registry unreachable). On failure the pins that ran
 * out come back as `missing` or `unreachable`; both are empty on success.
 */
export function waitForVersions({ pins, justPublished, fetchVersions, sleep, log }) {
  const budget = ({ name, version }) =>
    justPublished.has(`${name}@${version}`) ? JUST_PUBLISHED_BACKOFF : STANDARD_BACKOFF;
  let pending = pins;
  for (let i = 0; pending.length > 0; i++) {
    // The long schedule extends the standard one, so it times both.
    if (i > 0) sleep(JUST_PUBLISHED_BACKOFF[i]);
    const absent = pending
      .map((pin) => ({ pin, versions: fetchVersions(pin.name) }))
      .filter(({ pin, versions }) => !versions || !versions.has(pin.version));
    const spent = absent.filter(({ pin }) => i === budget(pin).length - 1);
    if (spent.length > 0)
      return {
        missing: spent.filter((s) => s.versions !== false).map((s) => s.pin),
        unreachable: spent.filter((s) => s.versions === false).map((s) => s.pin),
      };
    if (i === 0)
      for (const { pin } of absent)
        log(
          `  … ${pin.name}@${pin.version} not on npm yet — waiting up to ${minutes(budget(pin))}m in case it is still propagating`,
        );
    pending = absent.map((a) => a.pin);
  }
  return { missing: [], unreachable: [] };
}

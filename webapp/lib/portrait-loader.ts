/**
 * Loads MP portraits from bundestag.de without tripping its bot wall.
 *
 * ## The failure this exists for (ENG-317)
 *
 * Every portrait is hotlinked from `www.bundestag.de/resource/image/…`, and that
 * host sits behind the Enodia WAF (docs/api-research.md §2.6). Measured in a
 * real Chromium against www.bundestracker.de on 2026-12-04:
 *
 *   /parties/spd      121 portraits requested at once → 121 × 200 image/jpeg
 *   /parties/cdu-csu  209 requested at once, next     → 303 → /.enodia/challenge
 *   /parties/gruene    87 requested at once           → 87 × 303, ERR_BLOCKED_BY_ORB
 *   a single <img> of one portrait, minutes later     → still naturalWidth 0
 *
 * So the wall is not a hotlink rule (a Referer from bundestracker.de and none
 * at all were served identically) and not a missing `remotePatterns` entry
 * (portraits never went through `next/image`). It is a *burst* rule, scored
 * per visitor IP: a party page mounted one avatar per member and Radix's
 * `AvatarImage` preloaded every one of them in the same tick, so opening one
 * big Fraktion was enough to get the *reader* challenged — after which every
 * portrait on every page came back as an HTML challenge, which the browser
 * blocks as an image (ORB) and Radix then shows as initials.
 *
 * Proxying is not a way out: a server-side fetch is answered with the 303
 * challenge on the very first request (curl, with and without a browser
 * User-Agent and Referer), because passing it needs a browser that runs the
 * proof-of-work script. That rules out `/_next/image` and any route handler.
 *
 * ## What this does instead
 *
 * - **Only what is on screen.** `MPPhoto` asks for a portrait when it scrolls
 *   into view, not when it mounts — a 209-row table asks for a dozen.
 * - **A few at a time.** At most `MAX_IN_FLIGHT` requests are open at once; the
 *   rest queue. Results are cached per URL for the page session, so a portrait
 *   shown in the table and again in a tooltip costs one request.
 * - **Stop when the wall goes up.** After `TRIP_AFTER` failures the loader
 *   stops issuing requests for the rest of the page session and reports every
 *   queued and future portrait as failed. Each further request while challenged
 *   only lengthens the block, and the reader sees initials either way. One
 *   failure is not enough to trip it: a single stale URL is a 404, not a wall.
 *
 * Plain module state, no React, so it can be tested with an injected loader.
 */

export type PortraitStatus = "idle" | "loading" | "loaded" | "error"

/** Concurrent portrait requests allowed. Browsers default to six per host. */
export const MAX_IN_FLIGHT = 3

/** Failures after which the loader assumes it is being challenged. */
export const TRIP_AFTER = 3

/** Resolves true when the image decoded, false when it did not. */
export type ImageLoader = (src: string) => Promise<boolean>

/** The browser loader: decode into a detached `Image`, which also warms the
 * HTTP cache so the `<img>` rendered afterwards costs no second request. */
export const browserImageLoader: ImageLoader = (src) =>
  new Promise((resolve) => {
    const image = new window.Image()
    image.decoding = "async"
    image.onload = () => resolve(image.naturalWidth > 0)
    image.onerror = () => resolve(false)
    image.src = src
  })

export function createPortraitLoader(
  loader: ImageLoader,
  { maxInFlight = MAX_IN_FLIGHT, tripAfter = TRIP_AFTER } = {},
) {
  const status = new Map<string, PortraitStatus>()
  const listeners = new Set<() => void>()
  const queue: string[] = []
  let inFlight = 0
  let failures = 0

  const notify = () => {
    for (const listener of listeners) listener()
  }

  const tripped = () => failures >= tripAfter

  const settle = (src: string, ok: boolean) => {
    inFlight -= 1
    status.set(src, ok ? "loaded" : "error")
    if (!ok) failures += 1
    if (tripped()) {
      // Everything still waiting would be challenged too; fail it now rather
      // than send it.
      for (const waiting of queue.splice(0)) status.set(waiting, "error")
    }
    notify()
    pump()
  }

  const pump = () => {
    while (inFlight < maxInFlight && queue.length > 0 && !tripped()) {
      const src = queue.shift() as string
      inFlight += 1
      loader(src).then(
        (ok) => settle(src, ok),
        () => settle(src, false),
      )
    }
  }

  return {
    /** Where a portrait stands. `idle` until someone has asked for it. */
    getStatus(src: string): PortraitStatus {
      return status.get(src) ?? "idle"
    },

    /** Ask for a portrait. Idempotent: a URL is requested at most once. */
    request(src: string) {
      if (status.has(src)) return
      if (tripped()) {
        status.set(src, "error")
      } else {
        status.set(src, "loading")
        queue.push(src)
      }
      notify()
      pump()
    },

    subscribe(listener: () => void): () => void {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
  }
}

export type PortraitLoader = ReturnType<typeof createPortraitLoader>

let shared: PortraitLoader | null = null

/** The page session's one loader — shared, because the WAF counts per visitor,
 * not per component. */
export function portraitLoader(): PortraitLoader {
  shared ??= createPortraitLoader(browserImageLoader)
  return shared
}

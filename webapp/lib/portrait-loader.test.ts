import { describe, expect, test } from "bun:test"
import { createPortraitLoader, type ImageLoader } from "./portrait-loader"

/**
 * The throttle that keeps a party page from getting its reader challenged by
 * the bundestag.de WAF (ENG-317). Driven with a hand-resolved loader so each
 * test decides exactly when, and how, every request settles.
 */

function manualLoader() {
  const pending = new Map<string, (ok: boolean) => void>()
  const started: string[] = []
  const loader: ImageLoader = (src) =>
    new Promise((resolve) => {
      started.push(src)
      pending.set(src, resolve)
    })
  const settle = async (src: string, ok: boolean) => {
    pending.get(src)?.(ok)
    pending.delete(src)
    // Let the `.then` in the loader run.
    await Promise.resolve()
    await Promise.resolve()
  }
  return { loader, started, settle }
}

describe("createPortraitLoader", () => {
  test("never has more than maxInFlight requests open", async () => {
    const { loader, started, settle } = manualLoader()
    const portraits = createPortraitLoader(loader, { maxInFlight: 3 })
    for (let i = 0; i < 10; i++) portraits.request(`p${i}`)

    // The burst that tripped the WAF was 209 at once; here it is three.
    expect(started).toEqual(["p0", "p1", "p2"])
    expect(portraits.getStatus("p5")).toBe("loading")

    await settle("p0", true)
    expect(started).toEqual(["p0", "p1", "p2", "p3"])
    expect(portraits.getStatus("p0")).toBe("loaded")
  })

  test("asks for each URL once, however many avatars show it", async () => {
    const { loader, started, settle } = manualLoader()
    const portraits = createPortraitLoader(loader)
    portraits.request("a")
    portraits.request("a")
    await settle("a", true)
    portraits.request("a")
    expect(started).toEqual(["a"])
  })

  test("one failure is a broken URL, not a wall: loading continues", async () => {
    const { loader, started, settle } = manualLoader()
    const portraits = createPortraitLoader(loader, { maxInFlight: 1, tripAfter: 3 })
    portraits.request("stale")
    portraits.request("next")
    await settle("stale", false)
    expect(portraits.getStatus("stale")).toBe("error")
    expect(started).toEqual(["stale", "next"])
  })

  test("after tripAfter failures it stops sending and fails everything else", async () => {
    const { loader, started, settle } = manualLoader()
    const portraits = createPortraitLoader(loader, { maxInFlight: 2, tripAfter: 2 })
    for (const src of ["a", "b", "c", "d"]) portraits.request(src)
    await settle("a", false)
    // `c` takes a's slot; b and c are now open.
    await settle("b", false)

    // Tripped: d was queued and is failed without being sent; later requests too.
    expect(portraits.getStatus("d")).toBe("error")
    portraits.request("e")
    expect(portraits.getStatus("e")).toBe("error")
    expect(started).toEqual(["a", "b", "c"])
  })

  test("a loader that throws counts as a failure rather than hanging the queue", async () => {
    const portraits = createPortraitLoader(() => Promise.reject(new Error("boom")), {
      maxInFlight: 1,
    })
    portraits.request("x")
    await Promise.resolve()
    await Promise.resolve()
    expect(portraits.getStatus("x")).toBe("error")
  })

  test("subscribers hear about every change", async () => {
    const { loader, settle } = manualLoader()
    const portraits = createPortraitLoader(loader)
    let calls = 0
    const unsubscribe = portraits.subscribe(() => {
      calls += 1
    })
    portraits.request("a")
    await settle("a", true)
    expect(calls).toBe(2)
    unsubscribe()
    portraits.request("b")
    expect(calls).toBe(2)
  })
})

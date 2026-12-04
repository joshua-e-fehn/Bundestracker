import { describe, expect, test } from "bun:test"
import { existsSync, readdirSync } from "node:fs"
import { join } from "node:path"
import { NextRequest } from "next/server"
import { isDecodablePath, proxy, UNDECODABLE_PATH_TARGET } from "./proxy"

/**
 * The proxy's one rewrite: a path Next cannot percent-decode goes to a 404
 * rather than the plaintext 500 Next's route matcher answers with (ENG-314).
 *
 * Measured on a production build before the fix: `/votes/%C3`, `/mps/%C3`,
 * `/parties/%C3`, `/committees/%C3`, `/sittings/21/%C3` and
 * `/votes/own%C3` were all `500 Internal Server Error`, while the static
 * `/about%C3` was already a 404.
 */

describe("isDecodablePath", () => {
  test("ordinary and correctly encoded paths decode", () => {
    for (const path of [
      "/",
      "/votes/kn747ebq8cphpxs70zm8zbz72h8k2cbj",
      "/committees/Ausschuss%20f%C3%BCr%20Digitales",
      "/votes/%25C3",
    ]) {
      expect(isDecodablePath(path)).toBe(true)
    }
  })

  test("a malformed or truncated escape does not", () => {
    for (const path of ["/votes/%C3", "/mps/a%FF", "/parties/%zz", "/sittings/21/%", "/x/%E0%A4"]) {
      expect(isDecodablePath(path)).toBe(false)
    }
  })
})

describe("proxy", () => {
  test("passes a decodable path through untouched", () => {
    const response = proxy(new NextRequest("https://www.bundestracker.de/votes/notavalidid"))
    expect(response.headers.get("x-middleware-rewrite")).toBeNull()
    expect(response.headers.get("x-middleware-next")).toBe("1")
  })

  test("rewrites an undecodable path to the not-found target", () => {
    const response = proxy(new NextRequest("https://www.bundestracker.de/votes/%C3"))
    expect(response.headers.get("x-middleware-rewrite")).toBe(
      `https://www.bundestracker.de${UNDECODABLE_PATH_TARGET}`,
    )
  })

  test("the target is a path no route serves, so it renders the app-wide 404", () => {
    // A rewrite to a real page would turn a bad link into that page with a 200.
    const segment = UNDECODABLE_PATH_TARGET.replace(/^\//, "")
    expect(segment).not.toContain("/")
    expect(existsSync(join(import.meta.dir, "app", segment))).toBe(false)
    // And no top-level dynamic segment could catch it either.
    const dynamicTopLevel = readdirSync(join(import.meta.dir, "app")).filter((entry) =>
      entry.startsWith("["),
    )
    expect(dynamicTopLevel).toEqual([])
  })
})

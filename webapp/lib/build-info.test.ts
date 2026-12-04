import { describe, expect, test } from "bun:test"
import { currentBuild, type GitRunner, resolveBuildInfo, shortSha, UNKNOWN_SHA } from "./build-info"

const SHA_A = "4ffe1740d8b5c0b3a6f4d1e2c3b4a5968778695a"
const SHA_B = "0aad07a0bdb2e6129adb879fd6185d049268bab8"
const NOW = new Date("2026-12-04T10:00:00.000Z")

/** A git that answers rev-parse with `head` and status with `status`. */
function fakeGit(head: string | null, status: string | null = ""): GitRunner {
  return (args) => (args[0] === "rev-parse" ? head : status)
}

const noGit: GitRunner = () => null

describe("resolveBuildInfo", () => {
  test("the deploy script's build-env SHA wins over git", () => {
    // A CLI deploy uploads no .git, and a local .git (if present) could name
    // a different commit, so the explicit value has to win.
    const info = resolveBuildInfo({ NEXT_PUBLIC_GIT_SHA: SHA_A }, fakeGit(SHA_B), NOW)
    expect(info).toEqual({ sha: SHA_A, dirty: false, builtAt: NOW.toISOString() })
  })

  test("falls back to Vercel's own Git variable", () => {
    const info = resolveBuildInfo({ VERCEL_GIT_COMMIT_SHA: SHA_B }, noGit, NOW)
    expect(info.sha).toBe(SHA_B)
  })

  test("falls back to git rev-parse, and reports a dirty tree", () => {
    const info = resolveBuildInfo({}, fakeGit(`${SHA_A}\n`, " M webapp/app/page.tsx"), NOW)
    expect(info).toEqual({ sha: SHA_A, dirty: true, builtAt: NOW.toISOString() })
  })

  test("a clean git tree is not dirty", () => {
    expect(resolveBuildInfo({}, fakeGit(SHA_A, ""), NOW).dirty).toBe(false)
  })

  test("says unknown rather than guessing when nothing names a commit", () => {
    const info = resolveBuildInfo({}, noGit, NOW)
    expect(info).toEqual({ sha: UNKNOWN_SHA, dirty: null, builtAt: NOW.toISOString() })
  })

  test("ignores values that are not a full SHA", () => {
    // An abbreviated or empty value would read as provenance and is not.
    const info = resolveBuildInfo(
      { NEXT_PUBLIC_GIT_SHA: "4ffe174", VERCEL_GIT_COMMIT_SHA: "" },
      noGit,
      NOW,
    )
    expect(info.sha).toBe(UNKNOWN_SHA)
  })

  test("normalises case and whitespace", () => {
    expect(resolveBuildInfo({ NEXT_PUBLIC_GIT_SHA: ` ${SHA_A.toUpperCase()} ` }, noGit).sha).toBe(
      SHA_A,
    )
  })
})

describe("shortSha", () => {
  test("abbreviates a full SHA and leaves the unknown marker alone", () => {
    expect(shortSha(SHA_A)).toBe("4ffe174")
    expect(shortSha(UNKNOWN_SHA)).toBe(UNKNOWN_SHA)
  })
})

describe("currentBuild", () => {
  test("reads the inlined stamp", () => {
    const saved = { ...process.env }
    process.env.NEXT_PUBLIC_GIT_SHA = SHA_A
    process.env.NEXT_PUBLIC_GIT_DIRTY = "false"
    process.env.NEXT_PUBLIC_BUILT_AT = NOW.toISOString()
    try {
      expect(currentBuild()).toEqual({ sha: SHA_A, dirty: false, builtAt: NOW.toISOString() })
    } finally {
      process.env = saved
    }
  })

  test("an unstamped process reads as unknown, not as a commit", () => {
    const saved = { ...process.env }
    delete process.env.NEXT_PUBLIC_GIT_SHA
    delete process.env.NEXT_PUBLIC_GIT_DIRTY
    delete process.env.NEXT_PUBLIC_BUILT_AT
    try {
      expect(currentBuild()).toEqual({ sha: UNKNOWN_SHA, dirty: null, builtAt: null })
    } finally {
      process.env = saved
    }
  })
})

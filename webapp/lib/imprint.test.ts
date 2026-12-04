import { describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import {
  IMPRINT_ENV,
  type ImprintEnv,
  isProductionDeployment,
  REQUIRED_IMPRINT_FIELDS,
  readImprint,
  warnIfUnconfigured,
} from "./imprint"

/**
 * The Impressum reader. The property that matters most is the negative one:
 * with anything required missing, nothing is rendered as if it were complete —
 * the page must say "not yet configured", never print a half-notice.
 *
 * The values below are obviously placeholders on purpose; no real person's
 * details belong in this repository.
 */
const COMPLETE: ImprintEnv = {
  NEXT_PUBLIC_IMPRINT_NAME: "Erika Mustermann",
  NEXT_PUBLIC_IMPRINT_STREET: "Musterstraße 1",
  NEXT_PUBLIC_IMPRINT_POSTCODE_CITY: "12345 Musterstadt",
  NEXT_PUBLIC_IMPRINT_EMAIL: "impressum@example.org",
}

describe("readImprint", () => {
  test("a complete environment yields the details, optional fields absent", () => {
    const config = readImprint(COMPLETE)
    expect(config).toEqual({
      configured: true,
      details: {
        name: "Erika Mustermann",
        street: "Musterstraße 1",
        postcodeCity: "12345 Musterstadt",
        email: "impressum@example.org",
      },
    })
  })

  test("phone and § 18 MStV responsible person are passed through when set", () => {
    const config = readImprint({
      ...COMPLETE,
      NEXT_PUBLIC_IMPRINT_PHONE: "+49 30 000000",
      NEXT_PUBLIC_IMPRINT_MSTV_RESPONSIBLE: "Erika Mustermann\nMusterstraße 1",
    })
    expect(config.configured).toBe(true)
    if (!config.configured) return
    expect(config.details.phone).toBe("+49 30 000000")
    expect(config.details.mstvResponsible).toBe("Erika Mustermann\nMusterstraße 1")
  })

  test("an empty environment is unconfigured and names every required variable", () => {
    expect(readImprint({})).toEqual({
      configured: false,
      missing: [
        "NEXT_PUBLIC_IMPRINT_NAME",
        "NEXT_PUBLIC_IMPRINT_STREET",
        "NEXT_PUBLIC_IMPRINT_POSTCODE_CITY",
        "NEXT_PUBLIC_IMPRINT_EMAIL",
      ],
    })
  })

  for (const field of REQUIRED_IMPRINT_FIELDS) {
    test(`missing ${IMPRINT_ENV[field]} alone makes the whole imprint unconfigured`, () => {
      const env = { ...COMPLETE, [IMPRINT_ENV[field]]: undefined }
      expect(readImprint(env)).toEqual({ configured: false, missing: [IMPRINT_ENV[field]] })
    })
  }

  test("whitespace-only counts as unset, and values are trimmed", () => {
    expect(readImprint({ ...COMPLETE, NEXT_PUBLIC_IMPRINT_NAME: "   " })).toEqual({
      configured: false,
      missing: ["NEXT_PUBLIC_IMPRINT_NAME"],
    })
    const config = readImprint({
      ...COMPLETE,
      NEXT_PUBLIC_IMPRINT_NAME: "  Erika Mustermann \n",
      NEXT_PUBLIC_IMPRINT_PHONE: "  ",
    })
    expect(config.configured && config.details.name).toBe("Erika Mustermann")
    expect(config.configured && "phone" in config.details).toBe(false)
  })

  test("an email that is not an address is treated as missing", () => {
    expect(readImprint({ ...COMPLETE, NEXT_PUBLIC_IMPRINT_EMAIL: "not-an-email" })).toEqual({
      configured: false,
      missing: ["NEXT_PUBLIC_IMPRINT_EMAIL"],
    })
  })
})

describe("production warning", () => {
  const unconfigured = readImprint({})

  test("only the Vercel production deployment counts as production", () => {
    expect(isProductionDeployment({ NODE_ENV: "production", VERCEL_ENV: "production" })).toBe(true)
    // A preview is built with NODE_ENV=production too.
    expect(isProductionDeployment({ NODE_ENV: "production", VERCEL_ENV: "preview" })).toBe(false)
    expect(isProductionDeployment({ NODE_ENV: "production" })).toBe(false)
    expect(isProductionDeployment({ NODE_ENV: "development", VERCEL_ENV: "production" })).toBe(
      false,
    )
  })

  test("warns, naming the missing variables, when production is unconfigured", () => {
    const logged: string[] = []
    const warned = warnIfUnconfigured(
      unconfigured,
      { NODE_ENV: "production", VERCEL_ENV: "production" },
      (message) => logged.push(message),
    )
    expect(warned).toBe(true)
    expect(logged).toHaveLength(1)
    expect(logged[0]).toContain("IMPRESSUM NOT CONFIGURED")
    expect(logged[0]).toContain("NEXT_PUBLIC_IMPRINT_EMAIL")
  })

  test("stays quiet in development, in previews, and when configured", () => {
    const logged: string[] = []
    const log = (message: string) => logged.push(message)
    expect(warnIfUnconfigured(unconfigured, { NODE_ENV: "development" }, log)).toBe(false)
    expect(
      warnIfUnconfigured(unconfigured, { NODE_ENV: "production", VERCEL_ENV: "preview" }, log),
    ).toBe(false)
    expect(
      warnIfUnconfigured(
        readImprint(COMPLETE),
        { NODE_ENV: "production", VERCEL_ENV: "production" },
        log,
      ),
    ).toBe(false)
    expect(logged).toEqual([])
  })
})

describe("the variables are documented", () => {
  test("every imprint variable appears in webapp/.env.example", () => {
    const example = readFileSync(join(import.meta.dir, "..", ".env.example"), "utf8")
    for (const name of Object.values(IMPRINT_ENV)) {
      expect(example, name).toContain(name)
    }
  })

  test("imprintFromProcessEnv reads every variable by its literal name", () => {
    // Next inlines NEXT_PUBLIC_* only for a literal `process.env.NAME`
    // expression; a variable read any other way would be undefined in the build.
    const source = readFileSync(join(import.meta.dir, "imprint.ts"), "utf8")
    for (const name of Object.values(IMPRINT_ENV)) {
      expect(source, name).toContain(`process.env.${name}`)
    }
  })
})

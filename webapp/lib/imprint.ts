/**
 * The operator details the Impressum (`/impressum`) prints, read from the
 * environment.
 *
 * ## Why from the environment and not from the source
 *
 * § 5 DDG requires a name, a postal address and a way to reach the operator
 * quickly — a real person's real details. They do not belong in a public
 * repository's history, and they must never be *guessed*: an Impressum with an
 * invented address is worse than none, because it looks compliant while naming
 * nobody. So the page renders exactly what the deployment was given, and says
 * plainly when it was given nothing.
 *
 * `NEXT_PUBLIC_*` because the values are printed on a public page anyway, and
 * because that is how every other build-time value in this app is passed (see
 * webapp/.env.example). They are inlined at build time, so a change needs a
 * redeploy — the same as `NEXT_PUBLIC_SITE_URL`.
 *
 * ## Why a missing value does not fail the build
 *
 * A broken deploy of the whole site is a worse outcome than one page saying "not
 * yet configured": every other page would go down with it. Instead a production
 * build logs a loud warning (`warnIfUnconfigured`) and the page renders the
 * bilingual notice, so the gap is visible both to the operator in the build log
 * and to a reader on the page.
 */

/** The variables, by role. One table so the reader, the notice that lists what
 * is missing, and the tests cannot disagree about a name. */
export const IMPRINT_ENV = {
  name: "NEXT_PUBLIC_IMPRINT_NAME",
  street: "NEXT_PUBLIC_IMPRINT_STREET",
  postcodeCity: "NEXT_PUBLIC_IMPRINT_POSTCODE_CITY",
  email: "NEXT_PUBLIC_IMPRINT_EMAIL",
  phone: "NEXT_PUBLIC_IMPRINT_PHONE",
  mstvResponsible: "NEXT_PUBLIC_IMPRINT_MSTV_RESPONSIBLE",
} as const

type ImprintField = keyof typeof IMPRINT_ENV

/** Without these four there is no § 5 DDG notice to print. */
export const REQUIRED_IMPRINT_FIELDS = ["name", "street", "postcodeCity", "email"] as const

export type ImprintEnvName = (typeof IMPRINT_ENV)[ImprintField]

/** The raw environment this module reads: the six variables plus the two that
 * say whether this is the production deployment. */
export type ImprintEnv = Partial<Record<ImprintEnvName | "NODE_ENV" | "VERCEL_ENV", string>>

export type ImprintDetails = {
  name: string
  street: string
  postcodeCity: string
  email: string
  /** Optional: § 5 DDG asks for fast electronic contact, which email satisfies. */
  phone?: string
  /** Optional: only for journalistic-editorial content (§ 18 Abs. 2 MStV).
   * Free text — a name and an address, as the operator wants them printed. */
  mstvResponsible?: string
}

export type ImprintConfig =
  | { configured: true; details: ImprintDetails }
  | { configured: false; missing: ImprintEnvName[] }

/** Trimmed, with an all-whitespace value counted as unset — a variable set to
 * `" "` in a dashboard is a variable nobody filled in. */
function clean(value: string | undefined): string | undefined {
  const trimmed = value?.trim()
  return trimmed ? trimmed : undefined
}

/**
 * Parse the imprint from `env`. Pure: no logging, no `process.env`, so the tests
 * can hand it any environment.
 */
export function readImprint(env: ImprintEnv): ImprintConfig {
  const value = (field: ImprintField) => clean(env[IMPRINT_ENV[field]])

  const missing = REQUIRED_IMPRINT_FIELDS.filter((field) => value(field) === undefined).map(
    (field) => IMPRINT_ENV[field],
  )
  // Partial details are not rendered: an Impressum with a name and no address
  // is not a lesser Impressum, it is a misleading one.
  if (missing.length > 0) return { configured: false, missing }

  const email = value("email") as string
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    // A typo here leaves the operator unreachable while the page looks fine —
    // the one failure that defeats the purpose of the notice. Treated as unset.
    return { configured: false, missing: [IMPRINT_ENV.email] }
  }

  const phone = value("phone")
  const mstvResponsible = value("mstvResponsible")
  return {
    configured: true,
    details: {
      name: value("name") as string,
      street: value("street") as string,
      postcodeCity: value("postcodeCity") as string,
      email,
      ...(phone ? { phone } : {}),
      ...(mstvResponsible ? { mstvResponsible } : {}),
    },
  }
}

/** The production deployment, and only that: a Vercel preview is built with
 * `NODE_ENV=production` too, and is not where a missing Impressum matters. */
export function isProductionDeployment(env: ImprintEnv): boolean {
  return env.NODE_ENV === "production" && env.VERCEL_ENV === "production"
}

/**
 * Log a loud warning when the production deployment has no Impressum. Returns
 * whether it warned, so the tests can assert the decision without capturing
 * output. Never throws — see the module header for why.
 */
export function warnIfUnconfigured(
  config: ImprintConfig,
  env: ImprintEnv,
  log: (message: string) => void = console.error,
): boolean {
  if (config.configured || !isProductionDeployment(env)) return false
  log(
    `⚠ IMPRESSUM NOT CONFIGURED: /impressum is serving the "not yet configured" notice in production. Set ${config.missing.join(", ")} in the Vercel project's Production environment and redeploy. See webapp/.env.example.`,
  )
  return true
}

/**
 * The imprint for this build, from `process.env`, warning if production lacks
 * it.
 *
 * Each variable is named as a literal member expression rather than passing
 * `process.env` through: Next inlines `NEXT_PUBLIC_*` by matching that exact
 * expression (lib/auth-server.ts makes the same call for the same reason).
 */
export function imprintFromProcessEnv(): ImprintConfig {
  const env: ImprintEnv = {
    NEXT_PUBLIC_IMPRINT_NAME: process.env.NEXT_PUBLIC_IMPRINT_NAME,
    NEXT_PUBLIC_IMPRINT_STREET: process.env.NEXT_PUBLIC_IMPRINT_STREET,
    NEXT_PUBLIC_IMPRINT_POSTCODE_CITY: process.env.NEXT_PUBLIC_IMPRINT_POSTCODE_CITY,
    NEXT_PUBLIC_IMPRINT_EMAIL: process.env.NEXT_PUBLIC_IMPRINT_EMAIL,
    NEXT_PUBLIC_IMPRINT_PHONE: process.env.NEXT_PUBLIC_IMPRINT_PHONE,
    NEXT_PUBLIC_IMPRINT_MSTV_RESPONSIBLE: process.env.NEXT_PUBLIC_IMPRINT_MSTV_RESPONSIBLE,
    NODE_ENV: process.env.NODE_ENV,
    VERCEL_ENV: process.env.VERCEL_ENV,
  }
  const config = readImprint(env)
  warnIfUnconfigured(config, env)
  return config
}

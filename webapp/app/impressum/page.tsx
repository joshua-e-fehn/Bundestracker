import type { Metadata } from "next"
import { ImprintPage } from "@/components/imprint-page"
import { PageHeading } from "@/components/page-heading"
import { t } from "@/lib/i18n"
import { resolveServerLocale } from "@/lib/i18n-server"
import { imprintFromProcessEnv } from "@/lib/imprint"
import { pageMetadata } from "@/lib/page-metadata"

/**
 * `/impressum` — the provider identification § 5 DDG requires, plus the
 * data-source licences and a short liability note.
 *
 * The operator's details are read from the environment on the server
 * (lib/imprint.ts) and handed to the translated client body as plain data, so
 * nothing personal is in the source and the language toggle still works. With
 * the variables unset the page renders a bilingual "not yet configured" notice
 * rather than failing the build; a production deployment also logs a warning.
 *
 * `/imprint` redirects here (next.config.ts): German is the default locale and
 * "Impressum" is the term the law and German readers use.
 */
export async function generateMetadata(): Promise<Metadata> {
  const locale = await resolveServerLocale()
  return pageMetadata({
    path: "/impressum",
    title: t("imprint.title", locale),
    description: t("imprint.subtitle", locale),
    locale,
  })
}

export default function Impressum() {
  const imprint = imprintFromProcessEnv()
  return (
    // `max-w-4xl` — prose, like /about.
    <main className="mx-auto flex w-full max-w-4xl flex-col gap-10 px-4 py-10 sm:px-6 sm:py-14">
      <PageHeading titleKey="imprint.title" subtitleKey="imprint.subtitle" />
      <ImprintPage imprint={imprint} />
    </main>
  )
}

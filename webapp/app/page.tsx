import type { Metadata } from "next"
import { t } from "@/lib/i18n"
import { resolveServerLocale } from "@/lib/i18n-server"
import { pageMetadata } from "@/lib/page-metadata"
import { HomePage } from "./home-page"

/**
 * `/` — the server half of the home page, which exists to own its metadata.
 *
 * The page itself is a client component (app/home-page.tsx explains why), and a
 * `"use client"` module cannot export `generateMetadata`. Without this file the
 * home page inherited the layout's metadata, which is the very block that used
 * to stamp `canonical: "/"` onto every route on the site (ENG-313).
 */
export async function generateMetadata(): Promise<Metadata> {
  const locale = await resolveServerLocale()
  return {
    ...pageMetadata({
      path: "/",
      title: t("app.tagline", locale),
      description: t("app.description", locale),
      locale,
    }),
    // The home page is the one place the bare site name is the right `<title>`:
    // `absolute` skips the layout's "Bundestracker — %s" template.
    title: { absolute: `${t("app.name", locale)} — ${t("app.tagline", locale)}` },
  }
}

export default function Home() {
  return <HomePage />
}

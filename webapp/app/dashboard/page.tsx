import type { Metadata } from "next"
import { t } from "@/lib/i18n"
import { resolveServerLocale } from "@/lib/i18n-server"
import { pageMetadata } from "@/lib/page-metadata"
import { DashboardPage } from "./dashboard-page"

/**
 * `/dashboard` — the server half, which exists to own the route's metadata.
 *
 * The dashboard is a client component (app/dashboard/dashboard-page.tsx), and a
 * `"use client"` module cannot export `generateMetadata`; same split as `/`.
 */
export async function generateMetadata(): Promise<Metadata> {
  const locale = await resolveServerLocale()
  return pageMetadata({
    path: "/dashboard",
    title: t("nav.dashboard", locale),
    description: t("nav.dashboardHint", locale),
    locale,
  })
}

export default function Dashboard() {
  return <DashboardPage />
}

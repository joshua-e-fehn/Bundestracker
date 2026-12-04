"use client"

import { useLocale } from "@/components/providers/locale-provider"
import { currentBuild, shortSha, UNKNOWN_SHA } from "@/lib/build-info"
import { REPO_URL } from "@/lib/links"

/**
 * "Version 4ffe174": the commit this frontend was built from, linked to it on
 * GitHub.
 *
 * Shown in the footer beside "Daten Stand" because both describe where the page
 * came from. It also lets a reader's screenshot of a bug name the exact build.
 * `/api/version` gives the same value in machine-readable form, and that is what
 * the release runbook checks (docs/operations/release-and-rollback.md).
 *
 * The value is inlined at build time (lib/build-info.ts), so server and client
 * render the same text and there is nothing to load. An unknown build is
 * labelled as unknown, not hidden. In production that label means a deploy
 * bypassed `scripts/deploy-prod.sh`, which is worth seeing.
 */
export function BuildVersion() {
  const { t } = useLocale()
  const { sha } = currentBuild()

  if (sha === UNKNOWN_SHA) {
    return <span className="text-muted-foreground text-xs">{t("footer.versionUnknown")}</span>
  }

  const short = shortSha(sha)
  return (
    <a
      href={`${REPO_URL}/commit/${sha}`}
      target="_blank"
      rel="noreferrer noopener"
      title={t("footer.versionTitle", { sha })}
      className="rounded-md font-mono text-muted-foreground text-xs outline-none transition-colors hover:text-foreground focus-visible:ring-3 focus-visible:ring-ring/50"
    >
      {t("footer.version", { sha: short })}
    </a>
  )
}

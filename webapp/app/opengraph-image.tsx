import { readFile } from "node:fs/promises"
import { join } from "node:path"
import { ImageResponse } from "next/og"
import { t } from "@/lib/i18n"
import { SHARE_IMAGE } from "@/lib/page-metadata"

/**
 * The default share image — `/opengraph-image`, 1200×630.
 *
 * Before this existed the layout declared `twitter:card=summary_large_image`
 * with no image behind it, so every share rendered as a bare text card and
 * `/opengraph-image` was a 404 (ENG-313).
 *
 * ## One image for both languages
 *
 * A crawler fetches this URL without the reader's cookie, so the image cannot
 * know which language the page that linked it was in. It carries both taglines
 * instead — German first, as the default locale — and no figure that could go
 * stale: no MP count, no date, no score. It is rendered once at build time
 * (no request data is read) and cached as a static asset.
 *
 * The eagle is `app/apple-icon.png`, the 512 px rasterisation
 * scripts/render-icons.ts already commits; Satori cannot read the WebP logo in
 * public/.
 */

export const alt = `${t("app.name", "de")} — ${t("app.tagline", "de")} / ${t("app.tagline", "en")}`
export const size = { width: SHARE_IMAGE.width, height: SHARE_IMAGE.height }
export const contentType = "image/png"

/** The light-theme `--background`, `--foreground`, `--muted-foreground` and
 * `--gold-brand` from app/globals.css, as sRGB — Satori cannot resolve `var()`
 * or `oklch()`. Same duplication, for the same reason, as `themeColor` in
 * app/layout.tsx. */
const COLORS = {
  background: "#fafaf9",
  foreground: "#1c1b19",
  muted: "#6b6964",
  gold: "#d4a62a",
} as const

export default async function OpengraphImage() {
  const icon = await readFile(join(process.cwd(), "app", "apple-icon.png"))
  const iconSrc = `data:image/png;base64,${icon.toString("base64")}`
  return new ImageResponse(
    <div
      style={{
        width: "100%",
        height: "100%",
        display: "flex",
        flexDirection: "column",
        justifyContent: "center",
        padding: "0 96px",
        background: COLORS.background,
        color: COLORS.foreground,
        borderTop: `16px solid ${COLORS.gold}`,
      }}
    >
      <div style={{ display: "flex", alignItems: "center", gap: 36 }}>
        {/* biome-ignore lint/performance/noImgElement: Satori renders plain <img>; next/image does not exist here. */}
        <img src={iconSrc} width={132} height={132} alt="" style={{ borderRadius: 28 }} />
        <div style={{ fontSize: 96, fontWeight: 600, letterSpacing: "-0.025em" }}>
          {t("app.name", "de")}
        </div>
      </div>
      <div
        style={{
          display: "flex",
          flexDirection: "column",
          marginTop: 56,
          fontSize: 34,
          lineHeight: 1.35,
        }}
      >
        <div>{t("app.tagline", "de")}</div>
        <div style={{ color: COLORS.muted }}>{t("app.tagline", "en")}</div>
      </div>
    </div>,
    size,
  )
}

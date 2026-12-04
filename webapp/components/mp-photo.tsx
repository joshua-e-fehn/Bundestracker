"use client"

import { useEffect, useRef, useSyncExternalStore } from "react"
import { useLocale } from "@/components/providers/locale-provider"
import { Avatar, AvatarFallback } from "@/components/ui/avatar"
import { initials, portraitCredit } from "@/lib/bundestag"
import type { TranslationKey, TranslationValues } from "@/lib/i18n"
import { type PortraitStatus, portraitLoader } from "@/lib/portrait-loader"
import { cn } from "@/lib/utils"

/**
 * An MP's portrait, or their initials.
 *
 * ## The credit is not optional, and that is why it lives here
 *
 * `convex/schema.ts:207` states the licence condition plainly: these are
 * photographer-credited works, not open-licensed ones, and displaying the credit
 * is the condition of displaying the photograph. The pipeline honours that on
 * the way in — a portrait arriving without a credit is dropped rather than
 * stored bare — and 633 of the 635 WP21 rows carry one.
 *
 * The frontend did not honour it. `photoCredit` appeared nowhere in
 * `components/` or `app/`, so every portrait the site rendered was rendered
 * uncredited. That is a licensing exposure rather than a cosmetic gap, and it
 * was already live: four profiles served real photographs during one browser
 * test window with credits such as `Natalie Pawlik/ Photothek Media Lab`
 * nowhere in the page.
 *
 * So the credit is enforced by *this component* rather than left to each caller
 * to remember. `credit` is a required prop — a caller that has not thought about
 * it gets a type error rather than an uncredited photograph — and a `photoUrl`
 * with no credit falls back to initials, which is the same rule the pipeline
 * applies at the other end. A surface that cannot supply the credit therefore
 * cannot display the photo, which is the only arrangement that makes the licence
 * condition structural instead of a convention six components have to keep.
 *
 * ## How it is shown
 *
 * `title` on the image, so a reader can hover any portrait anywhere and see whose
 * work it is, plus a visually-hidden line for assistive technology. That is the
 * whole treatment at avatar sizes — a 24 px dot in a table row cannot carry
 * visible attribution without becoming unreadable. Where a portrait is the
 * subject of the page rather than a label on a row, the credit is printed:
 * `MPPhotoCredit` below does that, and components/mp-profile.tsx uses it under
 * the 112 px portrait.
 *
 * Deliberately not `next/image`. The sources are `bundestag.de` URLs behind the
 * Enodia WAF, which answers any server-side fetch, including the `/_next/image`
 * optimiser's, with a 303 to a proof-of-work page that only a browser can pass.
 * Proxying cannot work, so the browser has to load them itself.
 *
 * ## Why not Radix's `AvatarImage` any more (ENG-317)
 *
 * `AvatarImage` preloads its `src` the moment it mounts. On a party page that
 * is one request per member, all in the same tick: 209 for CDU/CSU. Measured
 * 2026-12-04, that burst got the *reader's* IP challenged by the WAF, and from
 * then on every portrait on every page came back as an HTML challenge, which
 * the browser blocks as an image, so the whole site fell back to initials.
 * lib/portrait-loader.ts now decides when a portrait is fetched: only once it
 * is on screen, a few at a time, and not at all once the wall has gone up.
 * The fallback is unchanged, initials on `bg-muted`, and it is what shows
 * while loading, on error, and when there is no photo or no credit.
 */
export function MPPhoto({
  name,
  photoUrl,
  /** Whose photograph it is, e.g. `Sanae Abdi/SPD-Fraktion`. Required, not
   * optional: see the note above on why a caller must supply it or show
   * initials. Null is the honest answer for the four rows that have no credit,
   * and it suppresses the photo rather than the attribution. */
  credit,
  /**
   * Set when the caller also renders `MPPhotoCredit` for this same portrait.
   *
   * Suppresses the visually-hidden line, which would otherwise be the *second*
   * time a screen reader hears the credit — once from here and once from the
   * caption it is already rendering. Verified in a browser on the profile page,
   * where both fired. The `title` stays either way: it is a hover affordance,
   * not an announcement.
   */
  creditShownSeparately = false,
  className,
}: {
  name: string
  photoUrl: string | null | undefined
  credit: string | null | undefined
  creditShownSeparately?: boolean
  className?: string
}) {
  const { t } = useLocale()
  // Both, or neither. The licence condition, as a single expression.
  const src = photoUrl && credit ? photoUrl : null
  const attribution = creditLine(credit, t)
  const ref = useRef<HTMLSpanElement>(null)
  const status = usePortraitStatus(src, ref)

  return (
    <Avatar ref={ref} className={cn("size-10", className)} data-portrait={status}>
      {src && status === "loaded" ? (
        // biome-ignore lint/performance/noImgElement: next/image cannot fetch these; see above
        <img
          src={src}
          alt={name}
          title={attribution ?? undefined}
          data-slot="avatar-image"
          className="aspect-square size-full rounded-full object-cover"
        />
      ) : (
        <AvatarFallback
          className="font-medium text-xs"
          // A portrait that exists but would not load is named as such on
          // hover; plain initials for a member with no photo say nothing.
          title={src && status === "error" ? t("mp.photoUnavailable") : undefined}
        >
          {initials(name)}
        </AvatarFallback>
      )}
      {src && attribution && !creditShownSeparately ? (
        <span className="sr-only">{attribution}</span>
      ) : null}
    </Avatar>
  )
}

/** The credit as printed, per §4 of the Bilddatenbank terms: see
 * `portraitCredit` in lib/bundestag.ts. Null when there is none. */
function creditLine(
  credit: string | null | undefined,
  t: (key: TranslationKey, values?: TranslationValues) => string,
): string | null {
  const parsed = portraitCredit(credit)
  if (!parsed) return null
  return t(parsed.namesBundestag ? "mp.photoCredit" : "mp.photoCreditVia", {
    credit: parsed.credit,
  })
}

/** Where `src` stands in the shared loader, without asking for it. */
function useLoaderStatus(src: string | null): PortraitStatus {
  return useSyncExternalStore(
    (listener) => portraitLoader().subscribe(listener),
    () => (src ? portraitLoader().getStatus(src) : "idle"),
    () => "idle",
  )
}

/**
 * Where this portrait stands in the shared loader, asking for it once the
 * avatar is near the viewport.
 *
 * Server rendering and the first client render both report `idle`, so the
 * initials are what is in the HTML and hydration never disagrees with it.
 */
function usePortraitStatus(
  src: string | null,
  ref: React.RefObject<HTMLSpanElement | null>,
): PortraitStatus {
  const status = useLoaderStatus(src)

  useEffect(() => {
    const node = ref.current
    if (!src || !node) return
    const loader = portraitLoader()
    if (loader.getStatus(src) !== "idle") return
    if (typeof IntersectionObserver === "undefined") {
      loader.request(src)
      return
    }
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          loader.request(src)
          observer.disconnect()
        }
      },
      { rootMargin: "200px" },
    )
    observer.observe(node)
    return () => observer.disconnect()
  }, [src, ref])

  return status
}

/**
 * The printed credit line under a portrait.
 *
 * Separate from `MPPhoto` because it is a different claim on the layout: the
 * avatar is a label on a row and this is a caption under a picture, so only the
 * surface where the portrait *is* the content — the profile page — has room for
 * it. Rendering nothing when there is no visible photograph keeps a stray
 * attribution from appearing under a set of initials.
 */
export function MPPhotoCredit({
  photoUrl,
  credit,
  className,
}: {
  photoUrl: string | null | undefined
  credit: string | null | undefined
  className?: string
}) {
  const { t } = useLocale()
  // Hidden once the portrait has failed: the avatar above is then initials,
  // and a credit under initials attributes a photograph nobody can see.
  const failed = useLoaderStatus(photoUrl ?? null) === "error"
  const line = photoUrl && !failed ? creditLine(credit, t) : null
  if (!line) return null
  return <p className={cn("text-[0.7rem] text-muted-foreground leading-snug", className)}>{line}</p>
}

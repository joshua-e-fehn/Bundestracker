"use client"

import { ExternalLink, Prose, Section } from "@/components/about-page"
import { CaveatNote } from "@/components/caveat-note"
import { useLocale } from "@/components/providers/locale-provider"
import type { ImprintConfig, ImprintDetails } from "@/lib/imprint"
import { ABGEORDNETENWATCH_URL, BUNDESTAG_OPEN_DATA_URL, CC0_URL, DIP_TERMS_URL } from "@/lib/links"

/**
 * The Impressum's body — see app/impressum/page.tsx.
 *
 * A client component only because it is translated; the operator details
 * arrive as props, read on the server from the environment (lib/imprint.ts).
 * The section furniture is /about's, so the two prose pages look alike.
 */
export function ImprintPage({ imprint }: { imprint: ImprintConfig }) {
  return (
    <div className="flex flex-col gap-12">
      {imprint.configured ? (
        <OperatorDetails details={imprint.details} />
      ) : (
        <NotConfigured missing={imprint.missing} />
      )}
      <DataSources />
      <LinkLiability />
    </div>
  )
}

function NotConfigured({ missing }: { missing: string[] }) {
  const { t } = useLocale()
  return (
    <section
      aria-labelledby="imprint-unconfigured-heading"
      className="rounded-lg border border-border/60 bg-muted/30 p-5"
    >
      <h2 id="imprint-unconfigured-heading" className="font-semibold text-lg tracking-tight">
        {t("imprint.notConfigured.title")}
      </h2>
      <p className="mt-2 max-w-prose text-muted-foreground text-sm leading-relaxed">
        {t("imprint.notConfigured.body")}
      </p>
      <ul className="mt-3 flex flex-col gap-1 font-mono text-xs">
        {missing.map((name) => (
          <li key={name}>{name}</li>
        ))}
      </ul>
    </section>
  )
}

function OperatorDetails({ details }: { details: ImprintDetails }) {
  const { t } = useLocale()
  return (
    <>
      <Section id="provider" titleKey="imprint.provider.title">
        {/* `<address>` is the element for an article's or page's contact
            information, which is exactly what this is. */}
        <address className="text-sm not-italic leading-relaxed">
          {details.name}
          <br />
          {details.street}
          <br />
          {details.postcodeCity}
        </address>
      </Section>

      <Section id="contact" titleKey="imprint.contact.title">
        <dl className="grid grid-cols-[max-content_minmax(0,1fr)] gap-x-4 gap-y-1 text-sm">
          <dt className="text-muted-foreground">{t("imprint.contact.email")}</dt>
          <dd className="break-words">
            <a
              href={`mailto:${details.email}`}
              className="underline decoration-border underline-offset-4 hover:decoration-foreground"
            >
              {details.email}
            </a>
          </dd>
          {details.phone && (
            <>
              <dt className="text-muted-foreground">{t("imprint.contact.phone")}</dt>
              <dd>{details.phone}</dd>
            </>
          )}
        </dl>
      </Section>

      {details.mstvResponsible && (
        <Section id="mstv" titleKey="imprint.mstv.title">
          {/* Free text, line breaks preserved: the operator decides how the
              name and address are laid out. */}
          <p className="whitespace-pre-line text-sm leading-relaxed">{details.mstvResponsible}</p>
        </Section>
      )}
    </>
  )
}

function DataSources() {
  const { t } = useLocale()
  return (
    <Section id="sources" titleKey="imprint.sources.title">
      <Prose>{t("imprint.sources.bundestag")}</Prose>
      <Prose>{t("imprint.sources.aw")}</Prose>
      <Prose>{t("imprint.sources.photos")}</Prose>
      <p className="flex flex-wrap gap-x-5 gap-y-2 text-sm">
        <ExternalLink href={BUNDESTAG_OPEN_DATA_URL}>
          {t("about.sources.openDataLink")}
        </ExternalLink>
        <ExternalLink href={DIP_TERMS_URL}>{t("imprint.sources.dipTerms")}</ExternalLink>
        <ExternalLink href={ABGEORDNETENWATCH_URL}>{t("about.sources.awLink")}</ExternalLink>
        <ExternalLink href={CC0_URL}>{t("imprint.sources.cc0")}</ExternalLink>
      </p>
      {/* The same attribution /about carries — one sentence, not two. */}
      <CaveatNote>{t("about.sources.attribution")}</CaveatNote>
    </Section>
  )
}

function LinkLiability() {
  const { t } = useLocale()
  return (
    <Section id="links" titleKey="imprint.links.title">
      <Prose>{t("imprint.links.body")}</Prose>
    </Section>
  )
}

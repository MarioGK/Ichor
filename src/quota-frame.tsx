/** Only the owner's /quota response supplies this origin. The owner's frame-src
 * policy restricts navigation to the same configured service. */
export type QuotaOrigin = string & { readonly __quotaOrigin: unique symbol }

export function quotaOrigin(value: unknown): QuotaOrigin | undefined {
  if (typeof value !== "string") return
  try {
    const { protocol, origin } = new URL(value)
    if (protocol !== "https:" && protocol !== "http:") return
    // Compare the original spelling so even paths normalized to "/" are refused.
    if (value === origin || value === origin + "/") return origin as QuotaOrigin
  } catch { return }
}

type Props = { origin: QuotaOrigin; here: boolean; onLoad: () => void }

export function QuotaFrame({ origin, here, onLoad }: Props) {
  if (!origin || quotaOrigin(origin) !== origin) return null
  return <iframe src={origin + "/"} title="Quota" referrerPolicy="no-referrer" data-here={here || undefined}
    sandbox="allow-scripts allow-same-origin allow-forms allow-popups allow-popups-to-escape-sandbox" onLoad={onLoad} />
}

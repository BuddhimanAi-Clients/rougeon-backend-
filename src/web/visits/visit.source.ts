export type VisitSource = 'meta_ad' | 'instagram' | 'facebook' | 'google' | 'direct' | 'other';

type Arrival = { utmSource?: string | undefined; utmMedium?: string | undefined; referrer?: string | undefined };

const META = /^(meta|facebook|fb|instagram|ig|messenger|msg|an|th|threads)$/i;
const PAID = /^(paid|cpc|ppc|cpm|ads?|paid[-_ ]?social)$/i;

const isHost = (referrer: string, domain: string) => referrer === domain || referrer.endsWith(`.${domain}`);

/**
 * Where a visit came from. Only links tagged as paid count as an ad: Facebook
 * and Instagram also add their own click ids to ordinary, unpaid links.
 */
export function visitSource({ utmSource = '', utmMedium = '', referrer = '' }: Arrival): VisitSource {
  const host = referrer.toLowerCase();
  if (META.test(utmSource) && PAID.test(utmMedium)) return 'meta_ad';
  if (/^(instagram|ig)$/i.test(utmSource) || isHost(host, 'instagram.com')) return 'instagram';
  if (/^(facebook|fb|messenger)$/i.test(utmSource) || isHost(host, 'facebook.com') || isHost(host, 'messenger.com')) return 'facebook';
  if (/^google$/i.test(utmSource) || /(^|\.)google\.[a-z.]+$/.test(host)) return 'google';
  return utmSource || host ? 'other' : 'direct';
}

/** Link previews, search engines and monitors are not visitors. */
export const isBot = (userAgent: string | undefined) => !userAgent || /bot\b|crawl|spider|facebookexternalhit|meta-external|headless|lighthouse|preview|monitor/i.test(userAgent);

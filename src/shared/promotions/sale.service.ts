import { SaleScope, type Prisma } from '@prisma/client';
import { prisma } from '../../configs/database.config.js';
import { priceVariant, resolveVariantPercents, type ActiveSale, type SaleChannel } from './sale-pricing.js';
import * as saleRepository from './sale.repository.js';

/** A sale on "Tops" also covers the categories under Tops. */
function withDescendants(ids: string[], categories: Array<{ id: string; parentId: string | null }>) {
  const result = new Set(ids);
  let grew = true;
  while (grew) {
    grew = false;
    for (const category of categories) {
      if (category.parentId && result.has(category.parentId) && !result.has(category.id)) {
        result.add(category.id);
        grew = true;
      }
    }
  }
  return result;
}

type SaleOptions = { at?: Date | undefined; client?: Prisma.TransactionClient };

const NONE: ReadonlySet<string> = new Set();

/** The live campaigns, each with the priced entries it stands for. */
async function loadLiveSales(channel: SaleChannel, options: SaleOptions = {}) {
  const client = options.client ?? prisma;
  const campaigns = await saleRepository.findLiveCampaigns(client, channel, options.at ?? new Date());
  const categories = campaigns.some((campaign) => campaign.scope === SaleScope.categories)
    ? await saleRepository.listCategoryParents(client)
    : [];
  const recoloured = campaigns.flatMap((campaign) => campaign.variantPercents.map(({ variant }) => variant.productId));
  const variants = recoloured.length > 0 ? await saleRepository.listVariantColours(client, [...new Set(recoloured)]) : [];
  return campaigns.map((campaign) => {
    const sale: ActiveSale = {
      id: campaign.id,
      name: campaign.name,
      headline: campaign.headline,
      percent: campaign.percent,
      scope: campaign.scope,
      startsAt: campaign.startsAt,
      endsAt: campaign.endsAt,
      stackWithMembership: campaign.stackWithMembership,
      showCountdown: campaign.showCountdown,
      theme: campaign.theme,
      productIds: new Set(campaign.products.map((product) => product.id)),
      categoryIds: withDescendants(campaign.categories.map((category) => category.id), categories),
      variantIds: NONE,
      skippedVariantIds: NONE,
    };
    return { campaign, sale, entries: entriesOf(sale, campaign, variants) };
  });
}

type LiveCampaign = Awaited<ReturnType<typeof saleRepository.findLiveCampaigns>>[number];

/** One entry per discount: an offer with different percentages is split by percentage. */
function entriesOf(sale: ActiveSale, campaign: LiveCampaign, variants: Awaited<ReturnType<typeof saleRepository.listVariantColours>>): ActiveSale[] {
  if (campaign.productPercents.length === 0) return [sale];
  const byPercent = new Map<number, { productIds: Set<string>; variantIds: Set<string>; skippedVariantIds: Set<string> }>();
  const entry = (percent: number) => {
    const existing = byPercent.get(percent) ?? { productIds: new Set<string>(), variantIds: new Set<string>(), skippedVariantIds: new Set<string>() };
    byPercent.set(percent, existing);
    return existing;
  };
  const productPercent = new Map(campaign.productPercents.map(({ productId, percent }) => [productId, percent]));
  for (const [productId, percent] of productPercent) entry(percent).productIds.add(productId);

  const own = new Set(campaign.variantPercents.map(({ variant }) => variant.productId));
  const candidates = variants.filter((variant) => own.has(variant.productId));
  const productOf = new Map(candidates.map((variant) => [variant.id, variant.productId]));
  for (const [variantId, percent] of resolveVariantPercents(campaign.variantPercents, candidates)) {
    const base = productPercent.get(productOf.get(variantId) ?? '');
    if (base === undefined || base === percent) continue;
    entry(base).skippedVariantIds.add(variantId);
    if (percent > 0) entry(percent).variantIds.add(variantId);
  }
  return [...byPercent].map(([percent, parts]) => ({ ...sale, percent, ...parts }));
}

/** Every live discount, one entry per percentage. */
export async function getActiveSales(channel: SaleChannel, options: SaleOptions = {}): Promise<ActiveSale[]> {
  return (await loadLiveSales(channel, options)).flatMap(({ entries }) => entries);
}

/** What the banner may promise: the biggest discount a customer can really find, not the limit the admin set. */
async function advertised(sale: ActiveSale, entries: ActiveSale[], isVaried: boolean) {
  if (!isVaried) return { percent: sale.percent, isUpTo: false };
  const range = await saleRepository.percentRange(entries)
    // Nothing in the offer is visible yet: say what it will be.
    ?? { min: Math.min(...entries.map(({ percent }) => percent)), max: Math.max(...entries.map(({ percent }) => percent)) };
  return { percent: range.max, isUpTo: range.min < range.max };
}

const REACH = { [SaleScope.all]: 0, [SaleScope.categories]: 1, [SaleScope.products]: 2 };
const SHOWCASE_SIZE = 8;

/** The products an offer's banner shows, with the photo of the colour that is on sale. */
async function showcase(entries: ActiveSale[], all: ActiveSale[]) {
  const variants = await saleRepository.listShowcase(entries, all, SHOWCASE_SIZE);
  return variants.flatMap((variant) => {
    const { price, originalPrice, sale } = priceVariant(all, variant);
    if (!sale) return [];
    const { media, images, name, slug } = variant.product;
    const colour = variant.color.toLowerCase();
    const photo = media.find((image) => image.color?.toLowerCase() === colour) ?? media.find((image) => image.color === null) ?? media[0];
    const first = Array.isArray(images) ? images.find((image): image is string => typeof image === 'string') : undefined;
    return [{
      name,
      slug,
      color: variant.color,
      imageUrl: photo?.publicUrl ?? first ?? null,
      percent: sale.percent,
      price: price.toFixed(2),
      originalPrice: originalPrice?.toFixed(2) ?? null,
    }];
  });
}

/** Live website sales for the banner, the widest first. */
export async function getCurrentSales() {
  const live = await loadLiveSales('web');
  const all = live.flatMap(({ entries }) => entries);
  const sales = await Promise.all(live.map(async ({ campaign, sale, entries }) => ({
    ...sale,
    ...(await advertised(sale, entries, campaign.productPercents.length > 0)),
    products: await showcase(entries, all),
    campaign,
  })));
  return sales
    .sort((a, b) => REACH[a.scope] - REACH[b.scope] || b.percent - a.percent)
    .map((sale) => ({
      id: sale.id,
      name: sale.name,
      headline: sale.headline,
      percent: sale.percent,
      // True when products have different discounts, so the banner says "up to".
      isUpTo: sale.isUpTo,
      scope: sale.scope,
      // The banner only says "everything" when nothing is left out.
      coversEverything: sale.scope === SaleScope.all && sale.productIds.size === 0,
      startsAt: sale.startsAt,
      endsAt: sale.endsAt,
      showCountdown: sale.showCountdown,
      theme: sale.theme,
      // The admin's own colours, in place of the theme's.
      colors: sale.campaign.bannerColor && sale.campaign.bannerAccent
        ? { background: sale.campaign.bannerColor, accent: sale.campaign.bannerAccent }
        : null,
      bannerStyle: sale.campaign.bannerStyle,
      bannerImageUrl: sale.campaign.bannerImageUrl,
      products: sale.products,
    }));
}

/** The discounts on the website right now, for "70% off", "50% off"… */
export async function getDiscounts() {
  const sales = await getActiveSales('web');
  return sales.length > 0 ? saleRepository.countByPercent(sales) : [];
}

const OFFERS_FIRST = 'offers-first';

/** Whether the biggest discounts lead the shop while an offer runs. On until an Admin turns it off. */
export async function getOffersFirst() {
  return (await saleRepository.readSetting(OFFERS_FIRST)) !== 'off';
}

export async function setOffersFirst(isOn: boolean) {
  await saleRepository.writeSetting(OFFERS_FIRST, isOn ? 'on' : 'off');
  return { offersFirst: isOn };
}

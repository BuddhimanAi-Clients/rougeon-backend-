import { ProductStatus, SaleScope, type Prisma } from '@prisma/client';
import { prisma } from '../../configs/database.config.js';
import type { ActiveSale, SaleChannel } from './sale-pricing.js';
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

/** The live campaigns as saved, each with its own percentages per product when it has them. */
async function loadLiveSales(channel: SaleChannel, options: SaleOptions = {}) {
  const client = options.client ?? prisma;
  const campaigns = await saleRepository.findLiveCampaigns(client, channel, options.at ?? new Date());
  const categories = campaigns.some((campaign) => campaign.scope === SaleScope.categories)
    ? await saleRepository.listCategoryParents(client)
    : [];
  return campaigns.map((campaign) => ({
    productPercents: campaign.productPercents,
    sale: {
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
    } satisfies ActiveSale,
  }));
}

/** One entry per discount: an offer with different percentages is split by percentage. */
export async function getActiveSales(channel: SaleChannel, options: SaleOptions = {}): Promise<ActiveSale[]> {
  return (await loadLiveSales(channel, options)).flatMap(({ sale, productPercents }) => {
    if (productPercents.length === 0) return [sale];
    const byPercent = new Map<number, Set<string>>();
    for (const { productId, percent } of productPercents) {
      byPercent.set(percent, (byPercent.get(percent) ?? new Set()).add(productId));
    }
    return [...byPercent].map(([percent, productIds]) => ({ ...sale, percent, productIds }));
  });
}

/** What the banner may promise: the biggest discount a customer can really find, not the limit the admin set. */
function advertised(sale: ActiveSale, productPercents: Array<{ percent: number; product: { status: ProductStatus } }>) {
  if (productPercents.length === 0) return { percent: sale.percent, isUpTo: false };
  const visible = productPercents.filter(({ product }) => product.status === ProductStatus.active);
  const percents = (visible.length ? visible : productPercents).map(({ percent }) => percent);
  const percent = Math.max(...percents);
  return { percent, isUpTo: Math.min(...percents) < percent };
}

const REACH = { [SaleScope.all]: 0, [SaleScope.categories]: 1, [SaleScope.products]: 2 };

/** Live website sales for the banner, the widest first. */
export async function getCurrentSales() {
  const sales = (await loadLiveSales('web')).map(({ sale, productPercents }) => ({ ...sale, ...advertised(sale, productPercents) }));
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
    }));
}

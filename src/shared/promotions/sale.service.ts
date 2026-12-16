import { SaleScope, type Prisma } from '@prisma/client';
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

export async function getActiveSales(
  channel: SaleChannel,
  options: { at?: Date | undefined; client?: Prisma.TransactionClient } = {},
): Promise<ActiveSale[]> {
  const client = options.client ?? prisma;
  const campaigns = await saleRepository.findLiveCampaigns(client, channel, options.at ?? new Date());
  const categories = campaigns.some((campaign) => campaign.scope === SaleScope.categories)
    ? await saleRepository.listCategoryParents(client)
    : [];
  return campaigns.map((campaign) => ({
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
  }));
}

const REACH = { [SaleScope.all]: 0, [SaleScope.categories]: 1, [SaleScope.products]: 2 };

/** Live website sales for the banner, the widest first. */
export async function getCurrentSales() {
  const sales = await getActiveSales('web');
  return [...sales]
    .sort((a, b) => REACH[a.scope] - REACH[b.scope] || b.percent - a.percent)
    .map((sale) => ({
      id: sale.id,
      name: sale.name,
      headline: sale.headline,
      percent: sale.percent,
      scope: sale.scope,
      // The banner only says "everything" when nothing is left out.
      coversEverything: sale.scope === SaleScope.all && sale.productIds.size === 0,
      startsAt: sale.startsAt,
      endsAt: sale.endsAt,
      showCountdown: sale.showCountdown,
      theme: sale.theme,
    }));
}

import type { Prisma } from '@prisma/client';
import { prisma } from '../../configs/database.config.js';

const campaignInclude = {
  products: { select: { id: true, name: true, images: true, status: true }, orderBy: { name: 'asc' as const } },
  categories: { select: { id: true, name: true }, orderBy: { name: 'asc' as const } },
  productPercents: { select: { productId: true, percent: true }, orderBy: { productId: 'asc' as const } },
  variantPercents: { select: { variantId: true, percent: true, variant: { select: { productId: true } } }, orderBy: { variantId: 'asc' as const } },
} satisfies Prisma.SaleCampaignInclude;

export function listCampaigns() {
  return prisma.saleCampaign.findMany({ include: campaignInclude, orderBy: [{ startsAt: 'desc' }, { id: 'asc' }] });
}

export function findCampaign(id: string) {
  return prisma.saleCampaign.findUnique({ where: { id }, include: campaignInclude });
}

export function createCampaign(data: Prisma.SaleCampaignCreateInput) {
  return prisma.saleCampaign.create({ data, include: campaignInclude });
}

export function updateCampaign(id: string, data: Prisma.SaleCampaignUpdateInput) {
  return prisma.saleCampaign.update({ where: { id }, data, include: campaignInclude });
}

export function deleteCampaign(id: string) {
  return prisma.saleCampaign.delete({ where: { id } });
}

export function countProducts(ids: string[]) {
  return prisma.product.count({ where: { id: { in: ids } } });
}

/** The variants whose product is in `productIds`. */
export function countVariants(ids: string[], productIds: string[]) {
  return prisma.productVariant.count({ where: { id: { in: ids }, productId: { in: productIds } } });
}

export function listVariants(productIds: string[]) {
  return prisma.productVariant.findMany({ where: { productId: { in: productIds }, archivedAt: null }, select: { id: true, productId: true, color: true } });
}

export function countBannerUses(objectKey: string) {
  return prisma.saleCampaign.count({ where: { bannerImageKey: objectKey } });
}

export function countCategories(ids: string[]) {
  return prisma.category.count({ where: { id: { in: ids } } });
}

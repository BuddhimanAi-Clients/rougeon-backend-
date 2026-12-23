import type { Prisma } from '@prisma/client';
import { prisma } from '../../configs/database.config.js';

const campaignInclude = {
  products: { select: { id: true, name: true, images: true }, orderBy: { name: 'asc' as const } },
  categories: { select: { id: true, name: true }, orderBy: { name: 'asc' as const } },
  productPercents: { select: { productId: true, percent: true }, orderBy: { productId: 'asc' as const } },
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

export function countCategories(ids: string[]) {
  return prisma.category.count({ where: { id: { in: ids } } });
}

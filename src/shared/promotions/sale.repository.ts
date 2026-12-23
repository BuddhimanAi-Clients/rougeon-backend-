import type { Prisma } from '@prisma/client';
import { prisma } from '../../configs/database.config.js';
import type { SaleChannel } from './sale-pricing.js';

type DatabaseClient = typeof prisma | Prisma.TransactionClient;

export function findLiveCampaigns(client: DatabaseClient, channel: SaleChannel, at: Date) {
  return client.saleCampaign.findMany({
    where: {
      isPaused: false,
      startsAt: { lte: at },
      OR: [{ endsAt: null }, { endsAt: { gt: at } }],
      ...(channel === 'pos' ? { appliesInStore: true } : {}),
    },
    include: {
      products: { select: { id: true } },
      categories: { select: { id: true } },
      productPercents: { select: { productId: true, percent: true, product: { select: { status: true } } } },
    },
    orderBy: [{ percent: 'desc' }, { startsAt: 'desc' }, { id: 'asc' }],
  });
}

export function listCategoryParents(client: DatabaseClient) {
  return client.category.findMany({ select: { id: true, parentId: true } });
}

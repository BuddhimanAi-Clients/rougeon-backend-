import { OrderStatus, PaymentStatus, SiteVisitEventType } from '@prisma/client';
import { prisma } from '../../configs/database.config.js';
import { envVariables } from '../../configs/env.config.js';

type Period = { start: Date; end: Date };
const inside = ({ start, end }: Period) => ({ gte: start, lt: end });

export const visitsPerDay = ({ start, end }: Period) => prisma.$queryRaw<Array<{ day: string; ad: number; other: number }>>`
  SELECT to_char("createdAt" AT TIME ZONE 'UTC' AT TIME ZONE ${envVariables.BUSINESS_TIMEZONE}, 'YYYY-MM-DD') AS day,
         count(*) FILTER (WHERE "fromAd")::int AS ad,
         count(*) FILTER (WHERE NOT "fromAd")::int AS other
  FROM "site_visits" WHERE "createdAt" >= ${start} AND "createdAt" < ${end}
  GROUP BY 1 ORDER BY 1`;

export const visitsBySource = (period: Period) => prisma.siteVisit.groupBy({ by: ['source'], where: { createdAt: inside(period) }, _count: true });

/** How many ad visits got as far as each step. */
export const adSteps = ({ start, end }: Period) => prisma.$queryRaw<Array<{ type: SiteVisitEventType; visits: number }>>`
  SELECT e."type", count(DISTINCT e."visitId")::int AS visits
  FROM "site_visit_events" e JOIN "site_visits" v ON v."id" = e."visitId"
  WHERE v."fromAd" AND v."createdAt" >= ${start} AND v."createdAt" < ${end}
  GROUP BY 1`;

export const adProducts = ({ start, end }: Period) => prisma.$queryRaw<Array<{ productId: string; name: string; category: string; views: number; bags: number }>>`
  SELECT p."id" AS "productId", p."name", c."name" AS category,
         count(*) FILTER (WHERE e."type" = 'product_view')::int AS views,
         count(*) FILTER (WHERE e."type" = 'add_to_cart')::int AS bags
  FROM "site_visit_events" e
  JOIN "site_visits" v ON v."id" = e."visitId"
  JOIN "products" p ON p."id" = e."productId"
  JOIN "categories" c ON c."id" = p."categoryId"
  WHERE v."fromAd" AND v."createdAt" >= ${start} AND v."createdAt" < ${end}
  GROUP BY 1, 2, 3 ORDER BY views DESC, bags DESC, p."name" LIMIT 20`;

export const adOrders = (period: Period) => prisma.order.findMany({
  where: { status: { not: OrderStatus.cancelled }, visitEvent: { visit: { fromAd: true, createdAt: inside(period) } } },
  select: {
    id: true, orderNumber: true, createdAt: true, subtotal: true, merchandiseDiscount: true,
    items: { select: { productName: true, qty: true, variant: { select: { productId: true } } } },
    payments: { where: { status: PaymentStatus.success }, select: { id: true }, take: 1 },
  },
  orderBy: { createdAt: 'desc' },
});

export const firstVisit = async () => (await prisma.siteVisit.findFirst({ orderBy: { createdAt: 'asc' }, select: { createdAt: true } }))?.createdAt ?? null;

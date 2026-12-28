import { OrderStatus, PaymentStatus, Prisma, type SiteVisitEventType } from '@prisma/client';
import { prisma } from '../../configs/database.config.js';
import { envVariables } from '../../configs/env.config.js';
import type { Audience, Followed } from './visit.schemas.js';

type Period = { start: Date; end: Date };
/** Campaigns of the links we send in Instagram messages start with this (the Website's `CAMPAIGN_LINKS`). */
const DM_CAMPAIGN = 'dm-';
/** The same people, for raw SQL on `site_visits` v and for Prisma. */
const isAudience = (audience: Audience) => audience === 'dm' ? Prisma.sql`COALESCE(v."campaign" LIKE ${`${DM_CAMPAIGN}%`}, false)` : Prisma.sql`v."fromAd"`;
const isFollowed = ({ audience, campaign }: Followed) => campaign ? Prisma.sql`(${isAudience(audience)} AND COALESCE(v."campaign" = ${campaign}, false))` : isAudience(audience);
const audienceVisit = (audience: Audience) => audience === 'dm' ? { campaign: { startsWith: DM_CAMPAIGN } } : { fromAd: true };
const inside = ({ start, end }: Period) => ({ gte: start, lt: end });

export const visitsPerDay = ({ start, end }: Period, followed: Followed) => prisma.$queryRaw<Array<{ day: string; ad: number; other: number }>>`
  SELECT to_char(v."createdAt" AT TIME ZONE 'UTC' AT TIME ZONE ${envVariables.BUSINESS_TIMEZONE}, 'YYYY-MM-DD') AS day,
         count(*) FILTER (WHERE ${isFollowed(followed)})::int AS ad,
         count(*) FILTER (WHERE NOT ${isFollowed(followed)})::int AS other
  FROM "site_visits" v WHERE v."createdAt" >= ${start} AND v."createdAt" < ${end}
  GROUP BY 1 ORDER BY 1`;

export const visitsBySource = (period: Period) => prisma.siteVisit.groupBy({ by: ['source'], where: { createdAt: inside(period) }, _count: true });

/** The audience's visits per campaign, and how many got as far as each step. A visit without a campaign is under null. */
export const campaignSteps = ({ start, end }: Period, audience: Audience) => prisma.$queryRaw<Array<{ campaign: string | null; visits: number; productViews: number; addToBag: number; checkout: number }>>`
  SELECT v."campaign", count(*)::int AS visits,
         count(*) FILTER (WHERE EXISTS (SELECT 1 FROM "site_visit_events" e WHERE e."visitId" = v."id" AND e."type" = 'product_view'))::int AS "productViews",
         count(*) FILTER (WHERE EXISTS (SELECT 1 FROM "site_visit_events" e WHERE e."visitId" = v."id" AND e."type" = 'add_to_cart'))::int AS "addToBag",
         count(*) FILTER (WHERE EXISTS (SELECT 1 FROM "site_visit_events" e WHERE e."visitId" = v."id" AND e."type" = 'checkout'))::int AS checkout
  FROM "site_visits" v
  WHERE ${isAudience(audience)} AND v."createdAt" >= ${start} AND v."createdAt" < ${end}
  GROUP BY 1 ORDER BY visits DESC, 1`;

/** How many of the followed visits got as far as each step. */
export const audienceSteps = ({ start, end }: Period, followed: Followed) => prisma.$queryRaw<Array<{ type: SiteVisitEventType; visits: number }>>`
  SELECT e."type", count(DISTINCT e."visitId")::int AS visits
  FROM "site_visit_events" e JOIN "site_visits" v ON v."id" = e."visitId"
  WHERE ${isFollowed(followed)} AND v."createdAt" >= ${start} AND v."createdAt" < ${end}
  GROUP BY 1`;

export const audienceProducts = ({ start, end }: Period, followed: Followed) => prisma.$queryRaw<Array<{ productId: string; name: string; category: string; views: number; bags: number }>>`
  SELECT p."id" AS "productId", p."name", c."name" AS category,
         count(*) FILTER (WHERE e."type" = 'product_view')::int AS views,
         count(*) FILTER (WHERE e."type" = 'add_to_cart')::int AS bags
  FROM "site_visit_events" e
  JOIN "site_visits" v ON v."id" = e."visitId"
  JOIN "products" p ON p."id" = e."productId"
  JOIN "categories" c ON c."id" = p."categoryId"
  WHERE ${isFollowed(followed)} AND v."createdAt" >= ${start} AND v."createdAt" < ${end}
  GROUP BY 1, 2, 3 ORDER BY views DESC, bags DESC, p."name" LIMIT 20`;

export const audienceOrders = (period: Period, audience: Audience) => prisma.order.findMany({
  where: { status: { not: OrderStatus.cancelled }, visitEvent: { visit: { ...audienceVisit(audience), createdAt: inside(period) } } },
  select: {
    id: true, orderNumber: true, createdAt: true, subtotal: true, merchandiseDiscount: true,
    visitEvent: { select: { visit: { select: { campaign: true } } } },
    items: { select: { productName: true, qty: true, variant: { select: { productId: true } } } },
    payments: { where: { status: PaymentStatus.success }, select: { id: true }, take: 1 },
  },
  orderBy: { createdAt: 'desc' },
});

export const firstVisit = async () => (await prisma.siteVisit.findFirst({ orderBy: { createdAt: 'asc' }, select: { createdAt: true } }))?.createdAt ?? null;

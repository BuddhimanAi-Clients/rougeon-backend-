import { Prisma, ProductStatus } from '@prisma/client';
import { prisma } from '../../configs/database.config.js';
import { onSaleSql, salePercentSql, type ActiveSale, type SaleChannel } from './sale-pricing.js';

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
      productPercents: { select: { productId: true, percent: true } },
      variantPercents: { select: { variantId: true, percent: true, variant: { select: { productId: true } } } },
    },
    orderBy: [{ percent: 'desc' }, { startsAt: 'desc' }, { id: 'asc' }],
  });
}

export function listVariantColours(client: DatabaseClient, productIds: string[]) {
  return client.productVariant.findMany({ where: { productId: { in: productIds } }, select: { id: true, productId: true, color: true } });
}

export function listCategoryParents(client: DatabaseClient) {
  return client.category.findMany({ select: { id: true, parentId: true } });
}

const visible = Prisma.sql`p."status" = ${ProductStatus.active}::"ProductStatus" AND v."archivedAt" IS NULL`;

/** The smallest and biggest discount an offer gives on products customers can see. */
export async function percentRange(entries: readonly ActiveSale[]) {
  const [row] = await prisma.$queryRaw<Array<{ min: number | null; max: number | null }>>(Prisma.sql`
    SELECT MIN(${salePercentSql(entries)})::int AS "min", MAX(${salePercentSql(entries)})::int AS "max"
    FROM "products" AS p JOIN "product_variants" AS v ON v."productId" = p."id"
    WHERE ${visible} AND ${onSaleSql(entries)}
  `);
  return row?.max ? { min: row.min!, max: row.max } : null;
}

/** How many products have each discount, the biggest first. */
export function countByPercent(sales: readonly ActiveSale[]) {
  return prisma.$queryRaw<Array<{ percent: number; products: number }>>(Prisma.sql`
    SELECT priced."percent", COUNT(DISTINCT priced."id")::int AS "products"
    FROM (
      SELECT p."id", ${salePercentSql(sales)}::int AS "percent"
      FROM "products" AS p JOIN "product_variants" AS v ON v."productId" = p."id"
      WHERE ${visible}
    ) AS priced
    WHERE priced."percent" > 0
    GROUP BY priced."percent"
    ORDER BY priced."percent" DESC
  `);
}

/**
 * Products in stock for an offer's banner. It takes one product of every
 * discount before a second one of any, so a banner "up to 70%" also shows what
 * is 50% and 30% off, then lists the biggest discounts first.
 */
export async function listShowcase(entries: readonly ActiveSale[], sales: readonly ActiveSale[], limit: number) {
  const rows = await prisma.$queryRaw<Array<{ variantId: string; percent: number }>>(Prisma.sql`
    WITH best AS (
      SELECT DISTINCT ON (p."id") p."id", v."id" AS "variantId", p."position", p."createdAt", ${salePercentSql(sales)}::int AS "percent"
      FROM "products" AS p JOIN "product_variants" AS v ON v."productId" = p."id"
      WHERE ${visible} AND v."stockQty" > 0 AND ${onSaleSql(entries)}
      ORDER BY p."id", "percent" DESC, v."stockQty" DESC, v."id"
    ), ranked AS (
      SELECT *, ROW_NUMBER() OVER (PARTITION BY "percent" ORDER BY "position" ASC NULLS FIRST, "createdAt" DESC, "id") AS "turn" FROM best
    ), picked AS (
      SELECT * FROM ranked ORDER BY "turn", "percent" DESC LIMIT ${limit}
    )
    SELECT "variantId", "percent" FROM picked ORDER BY "percent" DESC, "turn"
  `);
  const variants = await prisma.productVariant.findMany({
    where: { id: { in: rows.map((row) => row.variantId) } },
    select: { id: true, color: true, price: true, product: { select: { id: true, categoryId: true, name: true, slug: true, images: true, media: { orderBy: { sortOrder: 'asc' }, select: { publicUrl: true, color: true } } } } },
  });
  const byId = new Map(variants.map((variant) => [variant.id, variant]));
  return rows.flatMap((row) => byId.get(row.variantId) ?? []);
}

export async function readSetting(key: string) {
  return (await prisma.siteSetting.findUnique({ where: { key } }))?.value ?? null;
}

export async function writeSetting(key: string, value: string) {
  await prisma.siteSetting.upsert({ where: { key }, create: { key, value }, update: { value } });
}

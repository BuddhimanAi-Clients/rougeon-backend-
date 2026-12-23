import { Prisma, SaleScope, type SaleTheme } from '@prisma/client';

export type SaleChannel = 'web' | 'pos';

/**
 * A discount that is live right now, with its product rules resolved. An offer
 * with a different percentage per product becomes one of these per percentage,
 * all with the same id and name.
 */
export type ActiveSale = {
  id: string;
  name: string;
  headline: string | null;
  percent: number;
  scope: SaleScope;
  startsAt: Date;
  endsAt: Date | null;
  stackWithMembership: boolean;
  showCountdown: boolean;
  theme: SaleTheme;
  /** Scope "products": the products on sale. Otherwise: the products left out. */
  productIds: ReadonlySet<string>;
  /** Scope "categories": the chosen categories and everything under them. */
  categoryIds: ReadonlySet<string>;
};

export type SalePrice = {
  /** What the customer pays. */
  price: Prisma.Decimal;
  /** The normal price while the item is on sale, otherwise null. */
  originalPrice: Prisma.Decimal | null;
  sale: ActiveSale | null;
};

type SaleItem = { productId: string; categoryId: string };

function covers(sale: ActiveSale, item: SaleItem) {
  if (sale.scope === SaleScope.products) return sale.productIds.has(item.productId);
  if (sale.productIds.has(item.productId)) return false;
  return sale.scope === SaleScope.all || sale.categoryIds.has(item.categoryId);
}

/** Sales never add up: when several cover a product, the biggest discount wins. */
export function saleForProduct(sales: readonly ActiveSale[], item: SaleItem): ActiveSale | null {
  let best: ActiveSale | null = null;
  for (const sale of sales) {
    if (covers(sale, item) && (!best || sale.percent > best.percent)) best = sale;
  }
  return best;
}

/** Sale prices are whole rupees, rounded down, so the customer gets at least the advertised percentage. */
export function applySale(price: Prisma.Decimal, sale: ActiveSale | null): SalePrice {
  if (!sale) return { price, originalPrice: null, sale: null };
  const reduced = price.mul(100 - sale.percent).div(100).floor();
  // A rupee-level item would round down to free; it keeps its price instead.
  if (reduced.lt(1)) return { price, originalPrice: null, sale: null };
  return { price: reduced, originalPrice: price, sale };
}

export function priceVariant(
  sales: readonly ActiveSale[],
  variant: { price: Prisma.Decimal; product: { id: string; categoryId: string } },
): SalePrice {
  return applySale(variant.price, saleForProduct(sales, { productId: variant.product.id, categoryId: variant.product.categoryId }));
}

/**
 * The other offers that cover a product, priced as the checkout lines expect:
 * `originalPrice` is only kept for offers that do not combine with membership.
 */
export function memberAlternatives(
  sales: readonly ActiveSale[],
  variant: { price: Prisma.Decimal; product: { id: string; categoryId: string } },
) {
  const item = { productId: variant.product.id, categoryId: variant.product.categoryId };
  const chosen = saleForProduct(sales, item);
  return sales
    .filter((sale) => sale !== chosen && covers(sale, item))
    .map((sale) => {
      const priced = applySale(variant.price, sale);
      return { price: priced.price, originalPrice: sale.stackWithMembership ? null : priced.originalPrice };
    });
}

/** The part of a sale that product, cart and wishlist responses carry. */
export function saleSummary(sale: ActiveSale | null) {
  return sale && {
    id: sale.id,
    name: sale.name,
    percent: sale.percent,
    endsAt: sale.endsAt,
    showCountdown: sale.showCountdown,
    theme: sale.theme,
    stackWithMembership: sale.stackWithMembership,
  };
}

function saleCondition(sale: ActiveSale) {
  const productIds = [...sale.productIds];
  if (sale.scope === SaleScope.products) return Prisma.sql`p."id" = ANY(${productIds}::text[])`;
  const notExcluded = Prisma.sql`p."id" <> ALL(${productIds}::text[])`;
  return sale.scope === SaleScope.all
    ? notExcluded
    : Prisma.sql`(p."categoryId" = ANY(${[...sale.categoryIds]}::text[]) AND ${notExcluded})`;
}

/**
 * The same rules as `priceVariant`, as SQL over products `p` and variants `v`,
 * so catalogue filters and sorting follow the price the customer sees.
 */
export function salePriceSql(sales: readonly ActiveSale[]) {
  if (sales.length === 0) return Prisma.sql`v."price"`;
  const branches = [...sales]
    .sort((a, b) => b.percent - a.percent)
    .map((sale) => {
      const reduced = Prisma.sql`FLOOR(v."price" * ${100 - sale.percent}::int / 100)`;
      return Prisma.sql`WHEN ${saleCondition(sale)} THEN CASE WHEN ${reduced} >= 1 THEN ${reduced} ELSE v."price" END`;
    });
  return Prisma.sql`(CASE ${Prisma.join(branches, ' ')} ELSE v."price" END)`;
}

export function onSaleSql(sales: readonly ActiveSale[]) {
  if (sales.length === 0) return Prisma.sql`FALSE`;
  return Prisma.sql`(${Prisma.join(sales.map(saleCondition), ' OR ')})`;
}

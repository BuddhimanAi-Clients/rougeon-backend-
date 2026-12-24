import type { Prisma } from '@prisma/client';
import { AppError } from '../errors/app-error.js';
import { paginatedResult } from '../http/pagination.js';
import { applySale, saleForItem, saleSummary, type ActiveSale, type SaleChannel } from '../promotions/sale-pricing.js';
import { getActiveSales, getOffersFirst } from '../promotions/sale.service.js';
import * as productRepository from './product.repository.js';
import type { PublicProductListQuery } from './product.schemas.js';

type PublicProductRecord = Awaited<
  ReturnType<typeof productRepository.findPublicProductBySlug>
>;

function imageUrls(images: Prisma.JsonValue) {
  return Array.isArray(images)
    ? images.filter((image): image is string => typeof image === 'string')
    : [];
}

export function toPublicProduct(
  product: NonNullable<PublicProductRecord>,
  sales: readonly ActiveSale[],
  includeExactStock = false,
) {
  const pricing = product.variants.map((variant) =>
    applySale(variant.price, saleForItem(sales, { variantId: variant.id, productId: product.id, categoryId: product.categoryId })));
  // Colours and sizes can have different discounts; the product shows the biggest.
  const percents = pricing.map((entry) => entry.sale?.percent ?? 0);
  const biggest = pricing[percents.indexOf(Math.max(...percents))]?.sale ?? null;
  const variants = product.variants.map((variant, index) => ({
    id: variant.id,
    sku: variant.sku,
    size: variant.size,
    color: variant.color,
    price: pricing[index]!.price.toFixed(2),
    // The normal price while the variant is on sale, otherwise null.
    originalPrice: pricing[index]!.originalPrice?.toFixed(2) ?? null,
    sale: saleSummary(pricing[index]!.sale),
    available: variant.stockQty > 0,
    // The storefront uses this only to prevent selecting an impossible quantity.
    // Checkout and inventory deductions still enforce the authoritative value.
    stockQty: variant.stockQty,
  }));
  const cheapest = pricing.reduce<(typeof pricing)[number] | undefined>(
    (minimum, entry) => (!minimum || entry.price.lessThan(minimum.price) ? entry : minimum),
    undefined,
  );

  return {
    id: product.id,
    name: product.name,
    slug: product.slug,
    description: product.description,
    images: imageUrls(product.images),
    // Photos with the colour they show; a null colour suits every colour.
    media: product.media.map((image) => ({ url: image.publicUrl, color: image.color })),
    membershipDiscountEligible: product.membershipDiscountEligible,
    createdAt: product.createdAt,
    category: product.category,
    variants,
    minPrice: cheapest?.price.toFixed(2) ?? null,
    minOriginalPrice: cheapest?.originalPrice?.toFixed(2) ?? null,
    // `isUpTo`: not every variant has this discount.
    sale: biggest && { ...saleSummary(biggest)!, isUpTo: Math.min(...percents) < biggest.percent },
    available: variants.some((variant) => variant.available),
  };
}

export async function getPublicProducts(
  query: PublicProductListQuery,
  includeExactStock = false,
) {
  const sales = await getActiveSales(query.channel);
  // The counter keeps the shop's own order.
  const offersLead = query.sort === 'featured' && query.channel === 'web' && sales.length > 0 && await getOffersFirst();
  const { products, total } = await productRepository.listPublicProducts(offersLead ? { ...query, sort: 'discount' } : query, sales);
  return paginatedResult(
    products.map((product) => toPublicProduct(product, sales, includeExactStock)),
    total,
    query,
  );
}

export async function getPublicProduct(slug: string, channel: SaleChannel, includeExactStock = false) {
  const product = await productRepository.findPublicProductBySlug(slug);
  if (!product) {
    throw new AppError(404, 'PRODUCT_NOT_FOUND', 'Product was not found');
  }
  return toPublicProduct(product, await getActiveSales(channel), includeExactStock);
}

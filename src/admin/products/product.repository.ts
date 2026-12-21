import { Prisma, ProductStatus } from '@prisma/client';
import { prisma } from '../../configs/database.config.js';
import { paginationArgs } from '../../shared/http/pagination.js';
import type { CreateProductBody, ListProductsQuery, UpdateProductBody } from './product.schemas.js';

function productWhere(query: ListProductsQuery): Prisma.ProductWhereInput {
  return {
    ...(query.categoryId ? { categoryId: query.categoryId } : {}),
    ...(query.status ? { status: query.status } : query.archived === 'hide' ? { status: { not: ProductStatus.archived } } : {}),
    ...(query.photos === 'missing' ? { media: { none: {} } } : {}),
    ...(query.search ? { AND: searchWords(query.search).map(wordMatch) } : {}),
  };
}

/** Same rule as the Admin Stock search: every typed word must match, in any order. */
function searchWords(search: string) {
  return search.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean).slice(0, 8);
}

function wordMatch(word: string): Prisma.ProductWhereInput {
  const insensitive = 'insensitive' as const;
  const sizeMatch: Prisma.ProductWhereInput = { variants: { some: { archivedAt: null, size: { equals: word, mode: insensitive } } } };
  // One or two letters ("L", "XL") mean a size, not every name containing that letter.
  if (word.length <= 2) return sizeMatch;
  const contains = { contains: word, mode: insensitive };
  return {
    OR: [
      { name: contains },
      { slug: contains },
      { category: { name: contains } },
      { variants: { some: { archivedAt: null, OR: [{ color: contains }, { sku: contains }] } } },
      sizeMatch,
    ],
  };
}

export function findCategory(id: string) {
  return prisma.category.findUnique({ where: { id }, select: { id: true, slug: true } });
}

export function slugExists(slug: string) {
  return prisma.product.findUnique({ where: { slug }, select: { id: true } });
}

export function createProduct(input: CreateProductBody & { slug: string }) {
  return prisma.product.create({ data: input, include: { category: true, variants: true, media: { orderBy: { sortOrder: 'asc' } } } });
}

export async function listProducts(query: ListProductsQuery) {
  const where = productWhere(query);
  return prisma.$transaction([
    prisma.product.findMany({
      where,
      include: {
        category: true,
        media: { orderBy: { sortOrder: 'asc' } },
        _count: { select: { variants: { where: { archivedAt: null } } } },
        // The list shows each product with its variants grouped by colour.
        variants: { where: { archivedAt: null }, select: { id: true, color: true, size: true, stockQty: true, price: true }, orderBy: [{ color: 'asc' }, { size: 'asc' }] },
      },
      orderBy: query.sort === 'name' ? [{ name: 'asc' }, { createdAt: 'desc' }, { id: 'asc' }] : [{ createdAt: 'desc' }, { id: 'asc' }],
      ...paginationArgs(query),
    }),
    prisma.product.count({ where }),
  ]);
}

/**
 * For products not archived that share a name inside the same category (any case
 * or spacing), how many there are. The same name in another category is a
 * different product (Project reign T-shirt and Project reign Hoodie).
 */
export async function sharedNameCounts(products: Array<{ name: string; categoryId: string }>) {
  if (!products.length) return new Map<string, number>();
  const names = [...new Set(products.map((product) => nameKey(product.name)))];
  const rows = await prisma.$queryRaw<Array<{ key: string; categoryId: string; count: bigint }>>`
    SELECT lower(regexp_replace(trim(name), '\\s+', ' ', 'g')) AS key, "categoryId", count(*) AS count
    FROM products
    WHERE status <> 'archived'
    GROUP BY 1, 2
    HAVING count(*) > 1 AND lower(regexp_replace(trim(name), '\\s+', ' ', 'g')) = ANY(${names})`;
  return new Map(rows.map((row) => [sameNameKey(row.key, row.categoryId), Number(row.count)]));
}

export function nameKey(name: string) {
  return name.trim().replace(/\s+/g, ' ').toLowerCase();
}

export function sameNameKey(name: string, categoryId: string) {
  return `${nameKey(name)}|${categoryId}`;
}

export function findProduct(id: string) {
  return prisma.product.findUnique({
    where: { id },
    include: { category: true, media: { orderBy: { sortOrder: 'asc' } }, variants: { orderBy: [{ sku: 'asc' }, { id: 'asc' }] } },
  });
}

export function updateProduct(id: string, input: UpdateProductBody) {
  const data: Prisma.ProductUncheckedUpdateInput = {};
  if (input.categoryId !== undefined) data.categoryId = input.categoryId;
  if (input.name !== undefined) data.name = input.name;
  if (input.slug !== undefined) data.slug = input.slug;
  if (input.description !== undefined) data.description = input.description;
  if (input.images !== undefined) data.images = input.images;
  if (input.status !== undefined) data.status = input.status;
  if (input.membershipDiscountEligible !== undefined) data.membershipDiscountEligible = input.membershipDiscountEligible;
  return prisma.product.update({
    where: { id },
    data,
    include: { category: true, media: { orderBy: { sortOrder: 'asc' } }, variants: { orderBy: { sku: 'asc' } } },
  });
}

export function archiveProduct(id: string) {
  return prisma.product.update({
    where: { id },
    data: { status: ProductStatus.archived },
    include: { category: true, media: { orderBy: { sortOrder: 'asc' } }, variants: { orderBy: { sku: 'asc' } } },
  });
}

export function findProductImage(productId: string, imageId: string) {
  return prisma.productImage.findFirst({ where: { id: imageId, productId } });
}

export function addProductImages(productId: string, images: Array<{ objectKey: string; publicUrl: string; detectedMimeType: string; byteSize: number; sortOrder: number; color: string | null; sourceName: string | null }>) {
  return prisma.$transaction(async (transaction) => {
    await transaction.productImage.createMany({ data: images.map((image) => ({ ...image, productId })) });
    const all = await transaction.productImage.findMany({ where: { productId }, orderBy: { sortOrder: 'asc' } });
    return transaction.product.update({ where: { id: productId }, data: { images: all.map((image) => image.publicUrl) }, include: { category: true, media: { orderBy: { sortOrder: 'asc' } }, variants: true } });
  });
}

export function setProductImageColor(productId: string, imageId: string, color: string | null) {
  return prisma.productImage.updateMany({ where: { id: imageId, productId }, data: { color } });
}

/** Renames a colour on every variant and photo of one product together. */
export function renameProductColor(productId: string, from: string, to: string) {
  return prisma.$transaction(async (transaction) => {
    const variants = await transaction.productVariant.updateMany({ where: { productId, color: { equals: from, mode: 'insensitive' } }, data: { color: to } });
    const images = await transaction.productImage.updateMany({ where: { productId, color: { equals: from, mode: 'insensitive' } }, data: { color: to } });
    return { variants: variants.count, images: images.count };
  });
}

export async function listCatalogColors() {
  const rows = await prisma.productVariant.findMany({ distinct: ['color'], select: { color: true }, orderBy: { color: 'asc' } });
  return rows.map((row) => row.color);
}

export function removeProductImage(productId: string, imageId: string) {
  return prisma.$transaction(async (transaction) => {
    const image = await transaction.productImage.findFirst({ where: { id: imageId, productId } });
    if (!image) return null;
    await transaction.productImage.delete({ where: { id: image.id } });
    const all = await transaction.productImage.findMany({ where: { productId }, orderBy: { sortOrder: 'asc' } });
    await transaction.product.update({ where: { id: productId }, data: { images: all.map((item) => item.publicUrl) } });
    return image;
  });
}

export function findForStatusChange(ids: string[]) {
  return prisma.product.findMany({
    where: { id: { in: ids } },
    select: { id: true, name: true, status: true, images: true, media: { select: { color: true } }, variants: { where: { archivedAt: null }, select: { stockQty: true, color: true } } },
  });
}

export function setStatus(ids: string[], status: 'active' | 'draft') {
  return prisma.product.updateMany({ where: { id: { in: ids }, status: { not: 'archived' } }, data: { status } });
}

export function listLiveInOrder() {
  return prisma.product.findMany({
    // Without a variant a product is not on the Website at all.
    where: { status: 'active', variants: { some: { archivedAt: null } } },
    select: {
      id: true, name: true, position: true, createdAt: true, images: true,
      category: { select: { id: true, name: true } },
      media: { orderBy: { sortOrder: 'asc' }, take: 1, select: { publicUrl: true } },
      variants: { where: { archivedAt: null }, select: { stockQty: true, price: true } },
    },
    orderBy: [{ position: { sort: 'asc', nulls: 'first' } }, { createdAt: 'desc' }, { id: 'asc' }],
  });
}

/**
 * Places the products 1, 2, 3… in one statement. An id that no longer exists is
 * skipped, and a product that went live after the page was opened keeps its
 * empty place, so it still shows first.
 */
export function savePositions(ids: string[]) {
  return prisma.$executeRaw`
    UPDATE "products" AS p SET "position" = placed."position"::int
    FROM unnest(${ids}::text[]) WITH ORDINALITY AS placed("id", "position")
    WHERE p."id" = placed."id"
  `;
}

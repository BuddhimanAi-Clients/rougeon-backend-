import { ProductStatus } from '@prisma/client';
import { prisma } from '../../configs/database.config.js';

export function listCategories() {
  return prisma.category.findMany({
    select: { id: true, name: true, slug: true, parentId: true, imageUrl: true },
    orderBy: [{ name: 'asc' }, { id: 'asc' }],
  });
}

/** Categories that hold a product the website lists: live, with at least one size/colour. */
export async function listCategoryIdsWithLiveProducts() {
  const rows = await prisma.product.findMany({
    where: { status: ProductStatus.active, variants: { some: { archivedAt: null } } },
    select: { categoryId: true },
    distinct: ['categoryId'],
  });
  return new Set(rows.map((row) => row.categoryId));
}

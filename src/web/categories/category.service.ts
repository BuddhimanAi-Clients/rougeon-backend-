import type { Category } from '@prisma/client';
import * as categoryRepository from './category.repository.js';

type PublicCategory = Pick<Category, 'id' | 'name' | 'slug' | 'parentId' | 'imageUrl'> & {
  children: PublicCategory[];
};

/**
 * The public category tree, without empty categories: a category is listed only
 * when it, or one of its subcategories, holds a live product. Otherwise a
 * customer would click it and find nothing.
 */
export async function getCategoryTree() {
  const [categories, withLiveProducts] = await Promise.all([
    categoryRepository.listCategories(),
    categoryRepository.listCategoryIdsWithLiveProducts(),
  ]);
  const byId = new Map<string, PublicCategory>(
    categories.map((category) => [category.id, { ...category, children: [] }]),
  );
  const roots: PublicCategory[] = [];

  for (const category of categories) {
    const node = byId.get(category.id)!;
    const parent = category.parentId ? byId.get(category.parentId) : undefined;
    if (parent) {
      parent.children.push(node);
    } else {
      roots.push(node);
    }
  }

  const prune = (nodes: PublicCategory[]): PublicCategory[] =>
    nodes.flatMap((node) => {
      const children = prune(node.children);
      return withLiveProducts.has(node.id) || children.length > 0 ? [{ ...node, children }] : [];
    });
  return prune(roots);
}

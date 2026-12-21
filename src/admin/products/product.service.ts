import type { Prisma } from '@prisma/client';
import { AppError } from '../../shared/errors/app-error.js';
import { paginatedResult } from '../../shared/http/pagination.js';
import type { CreateProductBody, ListProductsQuery, UpdateProductBody } from './product.schemas.js';
import * as productRepository from './product.repository.js';
import { generateSlug } from '../../shared/catalog/catalog-db.js';
import { STANDARD_SIZES, nameKey, normalizeColour, slugify } from '../../shared/catalog/catalog-text.js';
import { createObjectKey, deleteObject, inspectImage, publicMediaUrl, uploadImage } from '../../shared/media/media.service.js';

const MAX_PRODUCT_IMAGES = 20;
const MAX_PRODUCT_IMAGE_BYTES = 8 * 1024 * 1024;

type PhotoCheck = {
  images: Prisma.JsonValue;
  media: Array<{ color: string | null }>;
  variants: Array<{ color: string; archivedAt?: Date | null }>;
};

/**
 * Why a product may not be live yet, or null when it may. A live product needs
 * a photo, and every colour it is sold in needs one: a photo of that colour, or
 * a general ("All colours") photo. Products with only old URL photos and no
 * photo rows count those as general photos.
 */
export function missingPhotos(product: PhotoCheck): string | null {
  if (product.media.length === 0) {
    return Array.isArray(product.images) && product.images.length > 0 ? null : 'has no photos';
  }
  if (product.media.some((image) => image.color === null)) return null;
  const covered = new Set(product.media.map((image) => nameKey(image.color!)));
  const colours = [...new Set(product.variants.filter((variant) => !variant.archivedAt).map((variant) => variant.color))];
  const missing = colours.filter((colour) => !covered.has(nameKey(colour)));
  return missing.length ? `has no photo for ${missing.join(', ')}` : null;
}

function requirePhotosToGoLive(name: string, product: PhotoCheck) {
  const reason = missingPhotos(product);
  if (reason) {
    throw new AppError(422, 'PRODUCT_PHOTOS_REQUIRED', `${name} ${reason}. Upload photos first, then make it live.`);
  }
}

/** A live product must keep a photo for every colour; move it to draft first. */
function keepLivePhotos(product: PhotoCheck & { name: string; status: string }, after: PhotoCheck['media']) {
  if (product.status !== 'active') return;
  const reason = missingPhotos({ ...product, media: after });
  if (reason) {
    throw new AppError(409, 'PRODUCT_PHOTOS_REQUIRED', `${product.name} is live and would then ${reason.replace(/^has/, 'have')}. Move it to draft first, or upload the new photo before removing the old one.`);
  }
}

async function requireCategory(categoryId: string) {
  const category = await productRepository.findCategory(categoryId);
  if (!category) {
    throw new AppError(404, 'CATEGORY_NOT_FOUND', 'Category was not found');
  }
  return category;
}

// Products in different categories may share a name. The first keeps the
// plain slug; the next gets its category added (classic-tee-kids), then a
// number. A slug typed in the form is treated the same way when taken.
export async function createProduct(input: CreateProductBody) {
  const category = await requireCategory(input.categoryId);
  if (input.status === 'active') requirePhotosToGoLive(input.name, { images: input.images, media: [], variants: [] });
  const base = input.slug ?? input.name;
  const slug = await generateSlug(
    base,
    async (candidate) => Boolean(await productRepository.slugExists(candidate)),
    [`${slugify(base)}-${category.slug}`],
  );
  return productRepository.createProduct({ ...input, slug });
}

export async function getProducts(query: ListProductsQuery) {
  const [products, total] = await productRepository.listProducts(query);
  // Flags a product with the same name as another in its category (often one product per colour by mistake).
  const shared = await productRepository.sharedNameCounts(products);
  const withNames = products.map((product) => ({ ...product, sameNameCount: product.status === 'archived' ? 0 : (shared.get(productRepository.sameNameKey(product.name, product.categoryId)) ?? 1) - 1 }));
  return paginatedResult(withNames, total, query);
}

export async function getProduct(id: string) {
  const product = await productRepository.findProduct(id);
  if (!product) throw new AppError(404, 'PRODUCT_NOT_FOUND', 'Product was not found');
  return product;
}

export async function updateProduct(id: string, input: UpdateProductBody) {
  const product = await getProduct(id);
  if (input.status === 'active' && product.status !== 'active') {
    requirePhotosToGoLive(product.name, { ...product, ...(input.images !== undefined && product.media.length === 0 ? { images: input.images } : {}) });
  }
  if (input.categoryId) await requireCategory(input.categoryId);
  return productRepository.updateProduct(id, input);
}

export async function archiveProduct(id: string) {
  await getProduct(id);
  return productRepository.archiveProduct(id);
}

function productColors(product: { variants: Array<{ color: string }> }) {
  return [...new Set(product.variants.map((variant) => variant.color))];
}

/** A photo's colour must be one this product is actually sold in. */
function resolveImageColor(product: { variants: Array<{ color: string }> }, raw: string | null | undefined) {
  if (!raw || !raw.trim()) return null;
  const wanted = normalizeColour(raw);
  const match = productColors(product).find((color) => nameKey(color) === nameKey(wanted));
  if (!match) {
    throw new AppError(422, 'PRODUCT_COLOR_UNKNOWN', `This product has no ${wanted} variant. Add the variant first, or upload these as general photos.`);
  }
  return match;
}

export async function addImages(
  id: string,
  files: Express.Multer.File[],
  options: { color?: string | null; skipExisting?: boolean } = {},
) {
  const product = await getProduct(id);
  if (files.length === 0) throw new AppError(400, 'IMAGE_REQUIRED', 'Select at least one image');
  const color = resolveImageColor(product, options.color);
  // Re-running an import must not upload the same file again.
  const already = new Set(product.media.filter((image) => (image.color ?? null) === color && image.sourceName).map((image) => image.sourceName));
  const fresh = options.skipExisting ? files.filter((file) => !already.has(file.originalname)) : files;
  const skipped = files.length - fresh.length;
  if (fresh.length === 0) return { product, added: 0, skipped };
  if (product.media.length + fresh.length > MAX_PRODUCT_IMAGES) {
    throw new AppError(400, 'PRODUCT_IMAGE_LIMIT', `A product can have at most ${MAX_PRODUCT_IMAGES} images`);
  }
  const inspected = await Promise.all(fresh.map((file) => inspectImage(file, MAX_PRODUCT_IMAGE_BYTES, { pngOnly: true })));
  const uploads = inspected.map((image, index) => ({ image, sourceName: fresh[index]!.originalname.slice(0, 200), objectKey: createObjectKey(`products/${id}`, image.extension) }));
  const uploaded: string[] = [];
  // After a photo is removed the count can be lower than the highest position.
  const nextSortOrder = product.media.reduce((highest, image) => Math.max(highest, image.sortOrder), -1) + 1;
  try {
    for (const upload of uploads) {
      await uploadImage(upload.objectKey, upload.image);
      uploaded.push(upload.objectKey);
    }
    const updated = await productRepository.addProductImages(id, uploads.map((upload, index) => ({
      objectKey: upload.objectKey,
      publicUrl: publicMediaUrl(upload.objectKey),
      detectedMimeType: upload.image.mimeType,
      byteSize: upload.image.byteSize,
      sortOrder: nextSortOrder + index,
      color,
      sourceName: upload.sourceName,
    })));
    return { product: updated, added: uploads.length, skipped };
  } catch (error) {
    await Promise.allSettled(uploaded.map((key) => deleteObject(key)));
    throw error;
  }
}

export async function setImageColor(productId: string, imageId: string, rawColor: string | null) {
  const product = await getProduct(productId);
  const color = resolveImageColor(product, rawColor);
  keepLivePhotos(product, product.media.map((image) => (image.id === imageId ? { color } : image)));
  const result = await productRepository.setProductImageColor(productId, imageId, color);
  if (result.count === 0) throw new AppError(404, 'PRODUCT_IMAGE_NOT_FOUND', 'Product image was not found');
  return getProduct(productId);
}

/** Fixes a misspelt colour in one step: its variants and photos move together. */
export async function renameColor(productId: string, rawFrom: string, rawTo: string) {
  const product = await getProduct(productId);
  const from = productColors(product).find((color) => nameKey(color) === nameKey(rawFrom));
  if (!from) throw new AppError(404, 'PRODUCT_COLOR_UNKNOWN', 'This product has no variant in that colour');
  const to = normalizeColour(rawTo);
  if (nameKey(from) !== nameKey(to)) {
    const targetSizes = new Set(product.variants.filter((variant) => nameKey(variant.color) === nameKey(to)).map((variant) => nameKey(variant.size)));
    const clash = product.variants.find((variant) => variant.color === from && targetSizes.has(nameKey(variant.size)));
    if (clash) {
      throw new AppError(409, 'VARIANT_ALREADY_EXISTS', `This product already has a ${to} / ${clash.size} variant, so ${from} cannot be renamed to ${to}`);
    }
  }
  await productRepository.renameProductColor(productId, from, to);
  return getProduct(productId);
}

export async function getCatalogOptions() {
  return { sizes: [...STANDARD_SIZES], colors: await productRepository.listCatalogColors() };
}

export async function removeImage(productId: string, imageId: string) {
  const product = await getProduct(productId);
  if (product.media.some((image) => image.id === imageId)) {
    keepLivePhotos({ ...product, images: [] }, product.media.filter((image) => image.id !== imageId));
  }
  const image = await productRepository.removeProductImage(productId, imageId);
  if (!image) throw new AppError(404, 'PRODUCT_IMAGE_NOT_FOUND', 'Product image was not found');
  if (image.objectKey) await deleteObject(image.objectKey);
}

/**
 * Make many products live (or back to draft) at once, as after the launch reset.
 * Archived products, products without a variant and products missing a photo for a
 * colour are skipped; the rest are changed and the reply says which have no stock yet.
 */
/** Live products in the order the Website shows them (sold-out ones are moved last there). */
export async function getWebsiteOrder() {
  const products = await productRepository.listLiveInOrder();
  return products.map(({ media, images, variants, ...product }) => ({
    ...product,
    image: media[0]?.publicUrl ?? (Array.isArray(images) && typeof images[0] === 'string' ? images[0] : null),
    stock: variants.reduce((sum, variant) => sum + variant.stockQty, 0),
    price: variants.length ? variants.reduce((low, variant) => variant.price.lessThan(low) ? variant.price : low, variants[0]!.price).toFixed(2) : null,
  }));
}

export async function saveWebsiteOrder(ids: string[]) {
  await productRepository.savePositions(ids);
  return getWebsiteOrder();
}

export async function setStatusBulk(ids: string[], status: 'active' | 'draft') {
  const found = await productRepository.findForStatusChange(ids);
  const missing = ids.filter((id) => !found.some((product) => product.id === id));
  const skipped = [
    ...missing.map((id) => ({ id, name: null as string | null, reason: 'not found' })),
    ...found.filter((product) => product.status === 'archived').map((product) => ({ id: product.id, name: product.name, reason: 'archived; restore it first' })),
    ...(status === 'active' ? found.filter((product) => product.status !== 'archived' && product.variants.length === 0).map((product) => ({ id: product.id, name: product.name, reason: 'has no sizes or colours yet' })) : []),
  ];
  if (status === 'active') {
    for (const product of found) {
      if (product.status === 'active' || skipped.some((entry) => entry.id === product.id)) continue;
      const reason = missingPhotos(product);
      if (reason) skipped.push({ id: product.id, name: product.name, reason });
    }
  }
  const changing = found.filter((product) => !skipped.some((entry) => entry.id === product.id));
  const result = await productRepository.setStatus(changing.map((product) => product.id), status);
  const names = (list: typeof changing) => list.map((product) => product.name);
  return {
    status,
    updated: result.count,
    skipped,
    liveWithoutStock: status === 'active' ? names(changing.filter((product) => product.variants.every((variant) => variant.stockQty <= 0))) : [],
    // Kept for older Admin apps: products now go live only with photos.
    liveWithoutPhotos: [] as string[],
  };
}

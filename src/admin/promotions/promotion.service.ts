import type { Prisma } from '@prisma/client';
import { AppError } from '../../shared/errors/app-error.js';
import { createObjectKey, deleteObject, inspectImage, publicMediaUrl, uploadImage } from '../../shared/media/media.service.js';
import { resolveVariantPercents } from '../../shared/promotions/sale-pricing.js';
import { getOffersFirst, setOffersFirst } from '../../shared/promotions/sale.service.js';
import type { CreatePromotionBody, PromotionBody, PromotionSettingsBody } from './promotion.schemas.js';
import * as promotionRepository from './promotion.repository.js';

type Campaign = NonNullable<Awaited<ReturnType<typeof promotionRepository.findCampaign>>>;

function campaignStatus(campaign: Campaign, now = new Date()) {
  if (campaign.endsAt && campaign.endsAt <= now) return 'ended';
  if (campaign.isPaused) return 'paused';
  return campaign.startsAt > now ? 'scheduled' : 'live';
}

function firstImage(images: Prisma.JsonValue) {
  return Array.isArray(images) ? images.find((image): image is string => typeof image === 'string') ?? null : null;
}

type VariantColour = Awaited<ReturnType<typeof promotionRepository.listVariants>>[number];

/** The smallest (above 0) and biggest discount the offer really gives. */
function discountRange(campaign: Campaign, percents: ReadonlyMap<string, number>, variants: readonly VariantColour[]) {
  if (campaign.productPercents.length === 0) return { min: campaign.percent, max: campaign.percent };
  const given = campaign.productPercents.flatMap(({ productId, percent }) => {
    const own = variants.filter((variant) => variant.productId === productId);
    return own.length > 0 ? own.map((variant) => percents.get(variant.id) ?? percent) : [percent];
  }).filter((percent) => percent > 0);
  return given.length > 0 ? { min: Math.min(...given), max: Math.max(...given) } : { min: 0, max: 0 };
}

function toResponse(campaign: Campaign, allVariants: readonly VariantColour[]) {
  const recoloured = new Set(campaign.variantPercents.map(({ variant }) => variant.productId));
  const variants = allVariants.filter((variant) => recoloured.has(variant.productId));
  // Includes sizes added after the offer was saved, priced the way customers see them.
  const percents = resolveVariantPercents(campaign.variantPercents, variants);
  const { bannerColor, bannerAccent, bannerImageKey: _key, ...fields } = campaign;
  return {
    ...fields,
    status: campaignStatus(campaign),
    colors: bannerColor && bannerAccent ? { background: bannerColor, accent: bannerAccent } : null,
    range: discountRange(campaign, percents, variants),
    products: campaign.products.map(({ id, name, images, status }) => ({ id, name, status, imageUrl: firstImage(images) })),
    variantPercents: [...percents].map(([variantId, percent]) => ({ variantId, percent })),
  };
}

async function campaignResponses(campaigns: Campaign[]) {
  const recoloured = campaigns.flatMap((campaign) => campaign.variantPercents.map(({ variant }) => variant.productId));
  const variants = recoloured.length > 0 ? await promotionRepository.listVariants([...new Set(recoloured)]) : [];
  return campaigns.map((campaign) => toResponse(campaign, variants));
}

const campaignResponse = async (campaign: Campaign) => (await campaignResponses([campaign]))[0]!;

async function requireCampaign(id: string) {
  const campaign = await promotionRepository.findCampaign(id);
  if (!campaign) throw new AppError(404, 'SALE_NOT_FOUND', 'Sale was not found');
  return campaign;
}

async function campaignFields(input: PromotionBody) {
  const { productIds, categoryIds, productPercents, variantPercents, colors, ...rest } = input;
  const fields = { ...rest, bannerColor: colors?.background ?? null, bannerAccent: colors?.accent ?? null };
  // Categories only mean something for a category sale.
  const categories = input.scope === 'categories' ? categoryIds : [];
  const [productCount, categoryCount, variantCount] = await Promise.all([
    promotionRepository.countProducts(productIds),
    promotionRepository.countCategories(categories),
    promotionRepository.countVariants(variantPercents.map(({ variantId }) => variantId), productIds),
  ]);
  if (productCount !== productIds.length) throw new AppError(422, 'PRODUCT_NOT_FOUND', 'One of the chosen products no longer exists');
  if (categoryCount !== categories.length) throw new AppError(422, 'CATEGORY_NOT_FOUND', 'One of the chosen categories no longer exists');
  if (variantCount !== variantPercents.length) throw new AppError(422, 'VARIANT_NOT_FOUND', 'One of the colours or sizes no longer exists. Reload the page and check the discounts');
  return { fields, variantPercents, products: productIds.map((id) => ({ id })), categories: categories.map((id) => ({ id })), percents: productPercents };
}

export async function list() {
  return campaignResponses(await promotionRepository.listCampaigns());
}

export async function settings() {
  return { offersFirst: await getOffersFirst() };
}

export function saveSettings(input: PromotionSettingsBody) {
  return setOffersFirst(input.offersFirst);
}

export async function create({ copyBannerFrom, ...input }: CreatePromotionBody) {
  const { fields, products, categories, percents, variantPercents } = await campaignFields(input);
  const original = copyBannerFrom ? await promotionRepository.findCampaign(copyBannerFrom) : null;
  return campaignResponse(await promotionRepository.createCampaign({
    ...fields,
    bannerImageUrl: original?.bannerImageUrl ?? null,
    bannerImageKey: original?.bannerImageKey ?? null,
    products: { connect: products },
    categories: { connect: categories },
    productPercents: { createMany: { data: percents } },
    variantPercents: { createMany: { data: variantPercents } },
  }));
}

export async function update(id: string, input: PromotionBody) {
  await requireCampaign(id);
  const { fields, products, categories, percents, variantPercents } = await campaignFields(input);
  return campaignResponse(await promotionRepository.updateCampaign(id, {
    ...fields,
    products: { set: products },
    categories: { set: categories },
    productPercents: { deleteMany: {}, createMany: { data: percents } },
    variantPercents: { deleteMany: {}, createMany: { data: variantPercents } },
  }));
}

export async function setPaused(id: string, isPaused: boolean) {
  if (campaignStatus(await requireCampaign(id)) === 'ended') throw new AppError(409, 'SALE_ENDED', 'This sale has already ended');
  return campaignResponse(await promotionRepository.updateCampaign(id, { isPaused }));
}

export async function endNow(id: string) {
  const campaign = await requireCampaign(id);
  if (campaignStatus(campaign) === 'ended') throw new AppError(409, 'SALE_ENDED', 'This sale has already ended');
  const now = new Date();
  if (campaign.startsAt > now) throw new AppError(409, 'SALE_NOT_STARTED', 'This sale has not started yet. Pause or delete it instead');
  return campaignResponse(await promotionRepository.updateCampaign(id, { endsAt: now }));
}

/** Orders and receipts keep their own copy of the sale name and prices. */
export async function remove(id: string) {
  const campaign = await requireCampaign(id);
  await promotionRepository.deleteCampaign(id);
  await discardBanner(campaign.bannerImageKey);
}

/** Removes a photo from storage once no offer uses it; a copied offer shares the photo of the original. */
async function discardBanner(objectKey: string | null) {
  if (objectKey && await promotionRepository.countBannerUses(objectKey) === 0) await deleteObject(objectKey).catch(() => undefined);
}

/** The admin's own banner photo. It also switches the banner to show a photo. */
export async function setBanner(id: string, file: Express.Multer.File | undefined) {
  const { bannerImageKey: previous } = await requireCampaign(id);
  if (!file) throw new AppError(400, 'IMAGE_REQUIRED', 'Select a photo');
  const image = await inspectImage(file, file.size);
  const objectKey = createObjectKey(`site/offer-${id}`, image.extension);
  await uploadImage(objectKey, image);
  try {
    const campaign = await promotionRepository.updateCampaign(id, { bannerImageUrl: publicMediaUrl(objectKey), bannerImageKey: objectKey, bannerStyle: 'photo' });
    await discardBanner(previous);
    return await campaignResponse(campaign);
  } catch (error) {
    if (await promotionRepository.countBannerUses(objectKey) === 0) await deleteObject(objectKey).catch(() => undefined);
    throw error;
  }
}

export async function removeBanner(id: string) {
  const { bannerImageKey: previous } = await requireCampaign(id);
  const campaign = await promotionRepository.updateCampaign(id, { bannerImageUrl: null, bannerImageKey: null });
  await discardBanner(previous);
  return campaignResponse(campaign);
}

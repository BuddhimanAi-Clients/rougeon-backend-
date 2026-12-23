import type { Prisma } from '@prisma/client';
import { AppError } from '../../shared/errors/app-error.js';
import type { PromotionBody } from './promotion.schemas.js';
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

function campaignResponse(campaign: Campaign) {
  return {
    ...campaign,
    status: campaignStatus(campaign),
    products: campaign.products.map(({ id, name, images }) => ({ id, name, imageUrl: firstImage(images) })),
  };
}

async function requireCampaign(id: string) {
  const campaign = await promotionRepository.findCampaign(id);
  if (!campaign) throw new AppError(404, 'SALE_NOT_FOUND', 'Sale was not found');
  return campaign;
}

async function campaignFields(input: PromotionBody) {
  const { productIds, categoryIds, productPercents, ...fields } = input;
  // Categories only mean something for a category sale.
  const categories = input.scope === 'categories' ? categoryIds : [];
  const [productCount, categoryCount] = await Promise.all([
    promotionRepository.countProducts(productIds),
    promotionRepository.countCategories(categories),
  ]);
  if (productCount !== productIds.length) throw new AppError(422, 'PRODUCT_NOT_FOUND', 'One of the chosen products no longer exists');
  if (categoryCount !== categories.length) throw new AppError(422, 'CATEGORY_NOT_FOUND', 'One of the chosen categories no longer exists');
  return { fields, products: productIds.map((id) => ({ id })), categories: categories.map((id) => ({ id })), percents: productPercents };
}

export async function list() {
  return (await promotionRepository.listCampaigns()).map(campaignResponse);
}

export async function create(input: PromotionBody) {
  const { fields, products, categories, percents } = await campaignFields(input);
  return campaignResponse(await promotionRepository.createCampaign({
    ...fields,
    products: { connect: products },
    categories: { connect: categories },
    productPercents: { createMany: { data: percents } },
  }));
}

export async function update(id: string, input: PromotionBody) {
  await requireCampaign(id);
  const { fields, products, categories, percents } = await campaignFields(input);
  return campaignResponse(await promotionRepository.updateCampaign(id, {
    ...fields,
    products: { set: products },
    categories: { set: categories },
    productPercents: { deleteMany: {}, createMany: { data: percents } },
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
  await requireCampaign(id);
  await promotionRepository.deleteCampaign(id);
}

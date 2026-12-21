import type { Prisma } from '@prisma/client';
import { prisma } from '../../configs/database.config.js';

/** A page that sends its visit twice is still one visit. */
export const createVisit = (data: Prisma.SiteVisitCreateManyInput) => prisma.siteVisit.createMany({ data, skipDuplicates: true });

export const visitExists = async (id: string) => (await prisma.siteVisit.count({ where: { id } })) > 0;

export const productExists = async (id: string) => (await prisma.product.count({ where: { id } })) > 0;

export const websiteOrderSince = async (id: string, since: Date) => (await prisma.order.count({ where: { id, posSaleId: null, createdAt: { gte: since } } })) > 0;

export const createEvent = (data: Prisma.SiteVisitEventCreateManyInput) => prisma.siteVisitEvent.createMany({ data, skipDuplicates: true });

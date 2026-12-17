import { Router } from 'express';
import { prisma } from '../../configs/database.config.js';

export const publicMembershipTierRouter = Router();

/** The membership tiers the storefront advertises: active ones, lowest first. Nothing about any customer. */
publicMembershipTierRouter.get('/', async (_request, response) => {
  const tiers = await prisma.membershipTier.findMany({
    where: { isActive: true },
    orderBy: { rank: 'asc' },
    select: { name: true, threshold: true, discountPercent: true, benefits: true, birthdayGiftDescription: true, rank: true },
  });
  response.status(200).json({ data: tiers });
});

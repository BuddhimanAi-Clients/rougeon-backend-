import { z } from 'zod';
import { prisma } from '../../configs/database.config.js';

export const SITE_THEMES = ['winter', 'christmas', 'dashain', 'tihar', 'holi', 'new-year'] as const;
export const siteThemeBodySchema = z.object({ theme: z.enum(SITE_THEMES).nullable() }).strict();

const KEY = 'theme';

/** The seasonal look the storefront is wearing, or null for none. */
export async function getSiteTheme() {
  const row = await prisma.siteSetting.findUnique({ where: { key: KEY } });
  return { theme: SITE_THEMES.find((theme) => theme === row?.value) ?? null };
}

export async function setSiteTheme(theme: (typeof SITE_THEMES)[number] | null) {
  if (theme === null) await prisma.siteSetting.deleteMany({ where: { key: KEY } });
  else await prisma.siteSetting.upsert({ where: { key: KEY }, create: { key: KEY, value: theme }, update: { value: theme } });
  return { theme };
}

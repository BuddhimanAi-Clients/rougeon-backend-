import { z } from 'zod';
import { prisma } from '../../configs/database.config.js';
import { AppError } from '../errors/app-error.js';
import { SITE_TEXTS, findSiteText, type SiteTextDefinition } from './site-text.catalog.js';

const PREFIX = 'text:';

export const siteTextKeyParamsSchema = z.object({ key: z.string().min(1).max(60) }).strict();
export const siteTextBodySchema = z.object({ value: z.string().max(1_000) }).strict();

/** Tidies what an administrator typed and checks it against that text's limits. */
export function cleanSiteText(definition: SiteTextDefinition, raw: string) {
  const lines = raw
    .replace(/\r\n?/g, '\n')
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u0009\u000B-\u001F\u007F]/g, '')
    .split('\n')
    .map((line) => line.replace(/[ \t]+/g, ' ').trim());
  while (lines.length > 0 && lines[0] === '') lines.shift();
  while (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
  const value = lines.join('\n');
  if (value === '') throw new AppError(400, 'SITE_TEXT_EMPTY', 'This text cannot be empty. Use “Use the original” to go back to the original wording.');
  if (lines.length > definition.maxLines) {
    throw new AppError(400, 'SITE_TEXT_TOO_MANY_LINES', definition.maxLines === 1 ? 'This text is a single line.' : `This text can have at most ${definition.maxLines} lines.`);
  }
  if (lines.some((line) => line === '')) throw new AppError(400, 'SITE_TEXT_BLANK_LINE', 'Remove the empty line in the middle.');
  if (value.replace(/\n/g, '').length > definition.maxLength) {
    throw new AppError(400, 'SITE_TEXT_TOO_LONG', `This text can be at most ${definition.maxLength} characters.`);
  }
  return value;
}

function requireDefinition(key: string) {
  const definition = findSiteText(key);
  if (!definition) throw new AppError(404, 'SITE_TEXT_NOT_FOUND', 'There is no such text on the website');
  return definition;
}

/** The wording administrators have changed, as `{ key: text }`. Anything not listed shows the website's own wording. */
export async function getSiteTexts() {
  const rows = await prisma.siteSetting.findMany({ where: { key: { startsWith: PREFIX } } });
  const texts: Record<string, string> = {};
  for (const row of rows) {
    const key = row.key.slice(PREFIX.length);
    if (findSiteText(key)) texts[key] = row.value;
  }
  return texts;
}

export async function listSiteTextsForAdmin() {
  const changed = await getSiteTexts();
  return SITE_TEXTS.map((definition) => ({ ...definition, value: changed[definition.key] ?? null }));
}

export async function setSiteText(key: string, raw: string) {
  const definition = requireDefinition(key);
  const value = cleanSiteText(definition, raw);
  // Saving the original wording is the same as having no change.
  if (value === definition.fallback) {
    await prisma.siteSetting.deleteMany({ where: { key: PREFIX + key } });
    return { ...definition, value: null };
  }
  await prisma.siteSetting.upsert({ where: { key: PREFIX + key }, create: { key: PREFIX + key, value }, update: { value } });
  return { ...definition, value };
}

export async function resetSiteText(key: string) {
  const definition = requireDefinition(key);
  await prisma.siteSetting.deleteMany({ where: { key: PREFIX + key } });
  return { ...definition, value: null };
}

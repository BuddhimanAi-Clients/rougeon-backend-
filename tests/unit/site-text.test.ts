import assert from 'node:assert/strict';
import test from 'node:test';
import { AppError } from '../../src/shared/errors/app-error.js';
import { SITE_TEXTS, SITE_TEXT_GROUPS, findSiteText } from '../../src/shared/site-text/site-text.catalog.js';
import { cleanSiteText } from '../../src/shared/site-text/site-text.service.js';

const title = findSiteText('home.film.title')!;
const link = findSiteText('home.categories.link')!;

test('every editable text has a unique key, a known group and original wording that fits its own limits', () => {
  assert.equal(new Set(SITE_TEXTS.map((text) => text.key)).size, SITE_TEXTS.length);
  for (const text of SITE_TEXTS) {
    assert.ok((SITE_TEXT_GROUPS as readonly string[]).includes(text.group), `${text.key} group`);
    assert.doesNotThrow(() => cleanSiteText(text, text.fallback), `${text.key} fallback`);
    assert.equal(cleanSiteText(text, text.fallback), text.fallback, `${text.key} unchanged by cleaning`);
  }
});

test('typed text is tidied: spaces, line endings, blank lines at the ends', () => {
  assert.equal(cleanSiteText(link, '  Shop    all  '), 'Shop all');
  assert.equal(cleanSiteText(title, '\n Shot in the rain.\r\n  Made for the street. \n\n'), 'Shot in the rain.\nMade for the street.');
});

test('empty text, too many lines, blank middle lines and long text are refused', () => {
  const refused = (definition: Parameters<typeof cleanSiteText>[0], value: string, code: string) =>
    assert.throws(() => cleanSiteText(definition, value), (error) => error instanceof AppError && error.code === code);
  refused(link, '   \n ', 'SITE_TEXT_EMPTY');
  refused(link, 'Shop\nall', 'SITE_TEXT_TOO_MANY_LINES');
  refused(title, 'One\nTwo\nThree', 'SITE_TEXT_TOO_MANY_LINES');
  refused(findSiteText('home.film.titlePhone')!, 'One\n\nThree', 'SITE_TEXT_BLANK_LINE');
  refused(link, 'x'.repeat(link.maxLength + 1), 'SITE_TEXT_TOO_LONG');
});

test('control characters are dropped', () => {
  assert.equal(cleanSiteText(link, 'Shop\u0000 all\u0007'), 'Shop all');
});

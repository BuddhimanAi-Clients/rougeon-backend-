import assert from 'node:assert/strict';
import test from 'node:test';
import sharp from 'sharp';
import { isOptimisable, renderVariant, variantKey } from '../../src/shared/media/image-variants.js';

test('only public photos get smaller copies', () => {
  for (const key of ['products/p1/2026-12-14/a.png', 'categories/c1/2026-12-14/a.PNG', 'site/home-story/2026-12-14/a.jpg']) assert.equal(isOptimisable(key), true, key);
  for (const key of ['payment-qr/2026-12-14/a.png', 'payment-proofs/o1/2026-12-14/a.jpg', 'site/home-hero-video/2026-12-14/a.mp4', 'products/p1/2026-12-14/a.w640.webp']) assert.equal(isOptimisable(key), false, key);
});

test('copies are stored beside the original', () => {
  assert.equal(variantKey('products/p1/2026-12-14/a.png', 640), 'products/p1/2026-12-14/a.w640.webp');
  assert.equal(variantKey('site/x/2026-12-14/a.jpeg', 160), 'site/x/2026-12-14/a.w160.webp');
});

test('a copy is WebP at the asked width, keeps transparency and is never enlarged', async () => {
  const original = await sharp({ create: { width: 800, height: 1000, channels: 4, background: { r: 255, g: 0, b: 0, alpha: 0.5 } } }).png().toBuffer();
  const small = await sharp(await renderVariant(original, 160)).metadata();
  assert.deepEqual([small.format, small.width, small.height, small.hasAlpha], ['webp', 160, 200, true]);
  assert.equal((await sharp(await renderVariant(original, 1400)).metadata()).width, 800);
});

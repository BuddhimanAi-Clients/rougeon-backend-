import assert from 'node:assert/strict';
import { test } from 'node:test';
import { isBot, visitSource } from '../../src/web/visits/visit.source.js';

test('a visit counts as an ad only when its link says it was paid', () => {
  assert.equal(visitSource({ utmSource: 'ig', utmMedium: 'paid' }), 'meta_ad');
  assert.equal(visitSource({ utmSource: 'fb', utmMedium: 'Paid_Social', referrer: 'l.facebook.com' }), 'meta_ad');
  assert.equal(visitSource({ utmSource: 'ig', utmMedium: 'social', referrer: 'l.instagram.com' }), 'instagram', 'a link in the profile');
  assert.equal(visitSource({ referrer: 'l.instagram.com' }), 'instagram');
  assert.equal(visitSource({ referrer: 'm.facebook.com' }), 'facebook');
  assert.equal(visitSource({ referrer: 'www.google.com.np' }), 'google');
  assert.equal(visitSource({ referrer: 'notfacebook.com' }), 'other');
  assert.equal(visitSource({ utmSource: 'google', utmMedium: 'cpc' }), 'google');
  assert.equal(visitSource({}), 'direct');
});

test('link previews and crawlers are not visitors, in-app browsers are', () => {
  assert.equal(isBot('facebookexternalhit/1.1'), true);
  assert.equal(isBot('Mozilla/5.0 (compatible; Googlebot/2.1)'), true);
  assert.equal(isBot(undefined), true);
  assert.equal(isBot('Mozilla/5.0 (iPhone; CPU iPhone OS 26_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148 Instagram 400.0.0'), false);
});

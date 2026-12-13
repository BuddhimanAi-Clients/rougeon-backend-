import assert from 'node:assert/strict';
import test from 'node:test';
import { redactPath } from '../../src/shared/errors/redact.js';
import { webhookSecretMatches } from '../../src/shared/shipping/webhook-secret.js';

test('the courier webhook secret is removed from logged paths', () => {
  assert.equal(redactPath('/api/v1/integrations/ncm/webhook/s3cr3t-value'), '/api/v1/integrations/ncm/webhook/[redacted]');
  assert.equal(redactPath('/api/v1/integrations/ncm/webhook/s3cr3t?x=1'), '/api/v1/integrations/ncm/webhook/[redacted]?x=1');
  assert.equal(redactPath('/api/v1/orders/abc'), '/api/v1/orders/abc');
});

test('webhook secrets must match exactly', () => {
  assert.equal(webhookSecretMatches('a'.repeat(40), 'a'.repeat(40)), true);
  assert.equal(webhookSecretMatches('a'.repeat(39), 'a'.repeat(40)), false);
  assert.equal(webhookSecretMatches('b'.repeat(40), 'a'.repeat(40)), false);
  assert.equal(webhookSecretMatches(undefined, 'a'.repeat(40)), false);
  assert.equal(webhookSecretMatches('anything', undefined), false);
  assert.equal(webhookSecretMatches('', ''), false);
});

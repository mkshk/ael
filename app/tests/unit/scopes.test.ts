// Permissions in plain words (renderer/src/lib/scopes.ts), for the plan card and the Packs grant form.
import { describe, expect, it } from 'vitest';
import { needText, scopeText, serviceTitle } from '../../src/renderer/src/lib/scopes';

describe('scopes in plain words', () => {
  it('names a connector scope by its service (decision 0026)', () => {
    expect(scopeText('connector.github')).toBe('Use your GitHub account');
    expect(scopeText('connector.google_drive')).toBe('Use your Google Drive account');
    expect(serviceTitle('woocommerce')).toBe('WooCommerce');
    expect(needText({ scope: 'connector.stripe', target: 'account', literal: 'shop' } as Parameters<typeof needText>[0])).toBe('Use your Stripe account: shop');
  });

  it('keeps the words of the scopes it knows, and the scope itself for one it does not', () => {
    expect(scopeText('web.fetch')).toBe('Read web pages');
    expect(scopeText('made.up')).toBe('made.up');
  });
});

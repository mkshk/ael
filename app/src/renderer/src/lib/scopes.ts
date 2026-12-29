// Permissions in plain words, for the Packs grant form and the Assistant's plan card.
import type { Need } from '../../../shared/editor';
import { t, tDynamic } from '../i18n';

/** Connector services whose names do not title-case right (the engine's manifests have every title). */
const SERVICE_TITLES: Record<string, string> = { github: 'GitHub', gitlab: 'GitLab', hubspot: 'HubSpot', paypal: 'PayPal', quickbooks: 'QuickBooks', woocommerce: 'WooCommerce' };

export function serviceTitle(service: string): string {
  return SERVICE_TITLES[service] ?? service.split('_').map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join(' ');
}

/** "Read files", "Send email", "Use your GitHub account": the scope's words, or the scope itself for one the app does not know. */
export function scopeText(scope: string): string {
  const connector = /^connector\.([a-z][a-z0-9_]*)$/.exec(scope);
  if (connector) return t('scope.connector', { service: serviceTitle(connector[1]!) });
  return tDynamic(`scope.${scope}`, scope);
}

/** What a step needs: the scope's words and what it applies to, when the plan knows. */
export function needText(need: Need): string {
  const words = scopeText(need.scope);
  if (need.literal !== null && need.literal !== undefined && typeof need.literal === 'string') return `${words}: ${need.literal}`;
  if (need.target) return `${words}: ${need.target}`;
  return words;
}

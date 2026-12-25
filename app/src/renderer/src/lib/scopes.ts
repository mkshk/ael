// Permissions in plain words, for the Packs grant form and the Assistant's plan card.
import type { Need } from '../../../shared/editor';
import { tDynamic } from '../i18n';

/** "Read files", "Send email": the scope's words, or the scope itself for one the app does not know. */
export function scopeText(scope: string): string {
  return tDynamic(`scope.${scope}`, scope);
}

/** What a step needs: the scope's words and what it applies to, when the plan knows. */
export function needText(need: Need): string {
  const words = scopeText(need.scope);
  if (need.literal !== null && need.literal !== undefined && typeof need.literal === 'string') return `${words}: ${need.literal}`;
  if (need.target) return `${words}: ${need.target}`;
  return words;
}

// Web search for workflows (engine `web.search`, decision 0010): what Settings → "Web search"
// shows and sends. The person picks one provider: the Brave Search API or the Mojeek Search API
// with their own key, or their own SearXNG. AEL does not install or run SearXNG. A key never
// crosses to the renderer: only whether one is saved.
import { z } from 'zod';

/** The providers that take a key. Their endpoints match the engine's (engine/src/ael/search.py). */
export const SearchKeyProviderSchema = z.enum(['brave', 'mojeek']);
export type SearchKeyProvider = z.infer<typeof SearchKeyProviderSchema>;

export const SearchProviderSchema = z.enum(['brave', 'mojeek', 'searxng']);
export type SearchProvider = z.infer<typeof SearchProviderSchema>;

export const SEARCH_ENDPOINTS: Record<SearchKeyProvider, string> = {
  brave: 'https://api.search.brave.com/res/v1/web/search',
  mojeek: 'https://api.mojeek.com/search',
};

/** The engine's environment variable for each provider's key (the engine's defaults for key_env). */
export const SEARCH_KEY_ENV: Record<SearchKeyProvider, string> = { brave: 'AEL_KEY_BRAVE', mojeek: 'AEL_KEY_MOJEEK' };

export const SEARCH_LABELS: Record<SearchProvider, string> = {
  brave: 'Brave Search API',
  mojeek: 'Mojeek Search API',
  searxng: 'SearXNG',
};

export const SearchInfoSchema = z
  .object({
    /** False where the OS offers no protected storage: a saved key is then only as private as its file. */
    keysProtected: z.boolean(),
    keys: z.object({ brave: z.boolean(), mojeek: z.boolean() }).strict(),
    /** The provider the policy names in [web.search], or null when it names none. */
    provider: SearchProviderSchema.nullable(),
    /** The SearXNG address, for provider searxng. */
    url: z.string().nullable(),
    /** Where searches go: the provider's endpoint. */
    endpoint: z.string().nullable(),
    /** The policy's web.search grants cover that endpoint, so workflows can search. */
    granted: z.boolean(),
    /** Set when the policy or the engine cannot be read. */
    problem: z.string().optional(),
  })
  .strict();
export type SearchInfo = z.infer<typeof SearchInfoSchema>;

export const SearchKeySchema = z.object({ provider: SearchKeyProviderSchema, key: z.string().min(1).max(1024) }).strict();
export type SearchKey = z.infer<typeof SearchKeySchema>;

export const SearchUseSchema = z.discriminatedUnion('provider', [
  z.object({ provider: z.literal('none') }).strict(),
  z.object({ provider: z.literal('brave') }).strict(),
  z.object({ provider: z.literal('mojeek') }).strict(),
  z.object({ provider: z.literal('searxng'), url: z.string().min(1).max(2048) }).strict(),
]);
export type SearchUse = z.infer<typeof SearchUseSchema>;

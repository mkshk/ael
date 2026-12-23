// The .ael language in Monaco: the TextMate grammar (./ael-grammar.ts) and the editing rules.
import { injectable } from '@theia/core/shared/inversify';
import * as monaco from '@theia/monaco-editor-core';
import type { LanguageGrammarDefinitionContribution } from '@theia/monaco/lib/browser/textmate/textmate-contribution';
import type { TextmateRegistry } from '@theia/monaco/lib/browser/textmate/textmate-registry';
import { AEL_LANGUAGE_ID, AEL_SCOPE, aelGrammar, aelLanguageConfiguration } from './ael-grammar.js';

@injectable()
export class AelLanguage implements LanguageGrammarDefinitionContribution {
  registerTextmateLanguage(registry: TextmateRegistry): void {
    monaco.languages.register({ id: AEL_LANGUAGE_ID, extensions: ['.ael'], aliases: ['AEL', 'ael'], mimetypes: ['text/x-ael'] });
    monaco.languages.setLanguageConfiguration(AEL_LANGUAGE_ID, aelLanguageConfiguration);
    registry.registerTextmateGrammarScope(AEL_SCOPE, {
      getGrammarDefinition: async () => ({ format: 'json', content: aelGrammar }),
    });
    registry.mapLanguageIdToTextmateGrammar(AEL_LANGUAGE_ID, AEL_SCOPE);
  }
}

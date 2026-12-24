// Registers the AEL themes and keeps the editor on the light or dark one to match the app.
// The desktop app sets Electron's theme source from the person's choice in Settings, which
// is what `prefers-color-scheme` reports to every page, this one included.
//
// Theia re-applies the `workbench.colorTheme` preference whenever a theme registers, so the
// switch moves that preference's *default* (as Theia's own `defaultTheme` config does at
// startup) instead of setting the theme directly. A theme the person picked in the editor's
// settings is theirs, and stays.
import { inject, injectable } from '@theia/core/shared/inversify';
import type { Disposable } from '@theia/core/lib/common';
import type { FrontendApplicationContribution } from '@theia/core/lib/browser';
import { PreferenceSchemaService } from '@theia/core/lib/common/preferences/preference-schema';
import { MonacoThemingService } from '@theia/monaco/lib/browser/monaco-theming-service';
import darkPlus from '@theia/monaco/data/monaco-themes/vscode/dark_plus.json' with { type: 'json' };
import darkVs from '@theia/monaco/data/monaco-themes/vscode/dark_vs.json' with { type: 'json' };
import lightPlus from '@theia/monaco/data/monaco-themes/vscode/light_plus.json' with { type: 'json' };
import lightVs from '@theia/monaco/data/monaco-themes/vscode/light_vs.json' with { type: 'json' };
import { AEL_THEMES } from './ael-themes.js';

const COLOR_THEME = 'workbench.colorTheme';

@injectable()
export class AelThemes implements FrontendApplicationContribution {
  @inject(MonacoThemingService) protected readonly monacoThemes!: MonacoThemingService;
  @inject(PreferenceSchemaService) protected readonly schema!: PreferenceSchemaService;
  private override: Disposable | undefined;

  initialize(): void {
    for (const theme of AEL_THEMES) {
      const includes = theme.base === 'dark' ? { './dark_plus.json': darkPlus, './dark_vs.json': darkVs } : { './light_plus.json': lightPlus, './light_vs.json': lightVs };
      this.monacoThemes.registerParsedTheme({ id: theme.id, label: theme.label, uiTheme: theme.uiTheme, json: theme.json, includes });
    }
  }

  onStart(): void {
    const media = window.matchMedia('(prefers-color-scheme: dark)');
    const follow = (): void => {
      const next = this.schema.registerOverride(COLOR_THEME, undefined, media.matches ? 'ael-dark' : 'ael-light');
      this.override?.dispose();
      this.override = next;
    };
    follow();
    media.addEventListener('change', follow);
  }
}

// The AEL extension's frontend (docs/decisions/0002-editor-integration.md):
// - the AEL themes, following the app's light or dark choice (prefers-color-scheme, which the
//   desktop app sets for the whole session);
// - the first layout, with the Explorer open;
// - the .ael language: grammar, brackets, comments;
// - diagnostics from the engine (`ael check --json`) in the Problems view;
// - commands: check, dry run, open the workflow in AEL to run it, open AEL's approvals;
// - showing a terminal when the desktop app's Servers panel asks (ael-client.ts);
// - Theia AI switched off for good: models are chosen in one place, AEL's roles;
// - telemetry level fixed at "off" for VS Code extensions.
import { ContainerModule } from '@theia/core/shared/inversify';
import { CommandContribution, MenuContribution } from '@theia/core/lib/common';
import { FrontendApplicationContribution } from '@theia/core/lib/browser';
import { ServiceConnectionProvider } from '@theia/core/lib/browser/messaging/service-connection-provider';
import { LanguageGrammarDefinitionContribution } from '@theia/monaco/lib/browser/textmate/textmate-contribution';
import { AIActivationService } from '@theia/ai-core/lib/browser/ai-activation-service';
import { TelemetryConsentProvider } from '@theia/telemetry/lib/common/telemetry-consent-provider';
import { AEL_SERVICE_PATH, AelService } from '../common/ael-protocol.js';
import { AelClientImpl } from './ael-client.js';
import { AelAiOff, AelTelemetryOff } from './ael-off.js';
import { AelCommands } from './ael-commands.js';
import { AelDiagnostics } from './ael-diagnostics.js';
import { AelLanguage } from './ael-language.js';
import { AelLayout } from './ael-layout.js';
import { AelThemes } from './ael-theme-contribution.js';

export default new ContainerModule((bind, _unbind, isBound, rebind) => {
  bind(AelClientImpl).toSelf().inSingletonScope();
  bind(AelService)
    .toDynamicValue((ctx) => ServiceConnectionProvider.createProxy<AelService>(ctx.container, AEL_SERVICE_PATH, ctx.container.get(AelClientImpl)))
    .inSingletonScope();

  bind(AelThemes).toSelf().inSingletonScope();
  bind(FrontendApplicationContribution).toService(AelThemes);

  bind(AelLayout).toSelf().inSingletonScope();
  bind(FrontendApplicationContribution).toService(AelLayout);

  bind(AelLanguage).toSelf().inSingletonScope();
  bind(LanguageGrammarDefinitionContribution).toService(AelLanguage);

  bind(AelDiagnostics).toSelf().inSingletonScope();
  bind(FrontendApplicationContribution).toService(AelDiagnostics);

  bind(AelCommands).toSelf().inSingletonScope();
  bind(CommandContribution).toService(AelCommands);
  bind(MenuContribution).toService(AelCommands);

  bind(AelAiOff).toSelf().inSingletonScope();
  if (isBound(AIActivationService)) rebind(AIActivationService).toService(AelAiOff);
  else bind(AIActivationService).toService(AelAiOff);

  bind(AelTelemetryOff).toSelf().inSingletonScope();
  if (isBound(TelemetryConsentProvider)) rebind(TelemetryConsentProvider).toService(AelTelemetryOff);
  else bind(TelemetryConsentProvider).toService(AelTelemetryOff);
});

// Two Theia services AEL keeps switched off, whatever the preferences say.
import { Emitter, type Event } from '@theia/core/lib/common';
import { ContextKeyService } from '@theia/core/lib/browser/context-key-service';
import { inject, injectable, postConstruct } from '@theia/core/shared/inversify';
import { ENABLE_AI_CONTEXT_KEY, type AIActivationService } from '@theia/ai-core/lib/browser/ai-activation-service';
import type { TelemetryConsentProvider } from '@theia/telemetry/lib/common/telemetry-consent-provider';

/**
 * Theia AI stays off. VS Code extension support pulls in @theia/ai-core, whose default marks
 * AI features active; AEL has its own agents, behind its own approvals, with models chosen in
 * one place (AEL's model roles). The plan rules out a second agent system with its own
 * LLM settings, so the views and commands that depend on this context key stay hidden.
 */
@injectable()
export class AelAiOff implements AIActivationService {
  @inject(ContextKeyService) protected readonly contextKeys!: ContextKeyService;
  readonly isActive = false;
  readonly canRun = false;
  private readonly never = new Emitter<boolean>();
  get onDidChangeActiveStatus(): Event<boolean> {
    return this.never.event;
  }
  get onDidChangeCanRun(): Event<boolean> {
    return this.never.event;
  }
  @postConstruct()
  protected init(): void {
    this.contextKeys.createKey(ENABLE_AI_CONTEXT_KEY, false);
  }
}

/** VS Code extensions see `vscode.env.isTelemetryEnabled === false`, always: AEL ships no telemetry. */
@injectable()
export class AelTelemetryOff implements TelemetryConsentProvider {
  readonly level = 'off' as const;
  readonly ready = Promise.resolve();
  private readonly never = new Emitter<never>();
  get onDidChangeTelemetryLevel(): Event<never> {
    return this.never.event;
  }
}

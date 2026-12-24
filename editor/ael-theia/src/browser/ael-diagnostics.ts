// Checks open .ael documents with the engine as they change, and shows the result in the
// editor and the Problems view.
import { inject, injectable } from '@theia/core/shared/inversify';
import URI from '@theia/core/lib/common/uri';
import type { FrontendApplicationContribution } from '@theia/core/lib/browser';
import { ProblemManager } from '@theia/markers/lib/browser/problem/problem-manager';
import { MonacoWorkspace } from '@theia/monaco/lib/browser/monaco-workspace';
import type { MonacoEditorModel } from '@theia/monaco/lib/browser/monaco-editor-model';
import { AelService } from '../common/ael-protocol.js';
import { AEL_LANGUAGE_ID } from './ael-grammar.js';
import { toEditorDiagnostic } from './diagnostics.js';

const OWNER = 'ael';
const DELAY_MS = 400;

@injectable()
export class AelDiagnostics implements FrontendApplicationContribution {
  @inject(MonacoWorkspace) protected readonly workspace!: MonacoWorkspace;
  @inject(ProblemManager) protected readonly problems!: ProblemManager;
  @inject(AelService) protected readonly service!: AelService;

  private readonly timers = new Map<string, number>();
  /** The latest request per document, so an older answer never replaces a newer one. */
  private readonly generation = new Map<string, number>();

  onStart(): void {
    for (const model of this.workspace.textDocuments) this.schedule(model);
    this.workspace.onDidOpenTextDocument((model) => this.schedule(model));
    this.workspace.onDidChangeTextDocument((event) => this.schedule(event.model));
    this.workspace.onDidCloseTextDocument((model) => {
      const key = model.uri;
      window.clearTimeout(this.timers.get(key));
      this.timers.delete(key);
      this.generation.delete(key);
      this.problems.setMarkers(new URI(key), OWNER, []);
    });
  }

  private isAel(model: MonacoEditorModel): boolean {
    return model.languageId === AEL_LANGUAGE_ID || model.uri.endsWith('.ael');
  }

  private schedule(model: MonacoEditorModel): void {
    if (!this.isAel(model)) return;
    const key = model.uri;
    window.clearTimeout(this.timers.get(key));
    this.timers.set(key, window.setTimeout(() => void this.check(model), DELAY_MS));
  }

  private async check(model: MonacoEditorModel): Promise<void> {
    const key = model.uri;
    const mine = (this.generation.get(key) ?? 0) + 1;
    this.generation.set(key, mine);
    const result = await this.service.check(model.getText());
    if (this.generation.get(key) !== mine) return;
    // Without the engine there is nothing to say about the file; old markers are not kept.
    const markers = result.ok ? result.diagnostics.map(toEditorDiagnostic) : [];
    this.problems.setMarkers(new URI(key), OWNER, markers);
  }
}

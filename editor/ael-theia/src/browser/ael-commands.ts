// AEL commands in the editor. Nothing here runs a workflow for real: the editor token allows
// checks and dry runs only. "Open in AEL to run" hands the file to the desktop app, where
// running it is a click in the app's own window, under the policy and its approvals.
import { inject, injectable } from '@theia/core/shared/inversify';
import { type Command, type CommandContribution, type CommandRegistry, MessageService, type MenuContribution, type MenuModelRegistry } from '@theia/core/lib/common';
import { FileUri } from '@theia/core/lib/common/file-uri';
import { EditorManager, EDITOR_CONTEXT_MENU } from '@theia/editor/lib/browser';
import { OutputChannelManager } from '@theia/output/lib/browser/output-channel';
import { AelService } from '../common/ael-protocol.js';
import { AEL_LANGUAGE_ID } from './ael-grammar.js';

export const AelCommandIds = {
  check: { id: 'ael.check', category: 'AEL', label: 'Check Workflow' } satisfies Command,
  dryRun: { id: 'ael.dryRun', category: 'AEL', label: 'Dry Run Workflow' } satisfies Command,
  openInApp: { id: 'ael.openInApp', category: 'AEL', label: 'Open in AEL to Run' } satisfies Command,
  approvals: { id: 'ael.openApprovals', category: 'AEL', label: 'Show Approvals in AEL' } satisfies Command,
};

const WHEN_AEL = `editorLangId == ${AEL_LANGUAGE_ID}`;

@injectable()
export class AelCommands implements CommandContribution, MenuContribution {
  @inject(EditorManager) protected readonly editors!: EditorManager;
  @inject(AelService) protected readonly service!: AelService;
  @inject(MessageService) protected readonly messages!: MessageService;
  @inject(OutputChannelManager) protected readonly outputs!: OutputChannelManager;

  private current(): { text: string; path: string } | null {
    const editor = this.editors.currentEditor?.editor;
    if (!editor || editor.document.languageId !== AEL_LANGUAGE_ID) return null;
    return { text: editor.document.getText(), path: FileUri.fsPath(editor.uri) };
  }

  registerCommands(registry: CommandRegistry): void {
    const enabled = { isEnabled: () => this.current() !== null, isVisible: () => this.current() !== null };
    registry.registerCommand(AelCommandIds.check, {
      ...enabled,
      execute: async () => {
        const doc = this.current();
        if (!doc) return;
        const result = await this.service.check(doc.text);
        if (!result.ok) {
          void this.messages.warn(result.message);
          return;
        }
        const errors = result.diagnostics.filter((d) => d.severity === 'error').length;
        const warnings = result.diagnostics.length - errors;
        if (result.valid && result.diagnostics.length === 0) void this.messages.info('The workflow is valid.');
        else void this.messages.info(`${errors} error${errors === 1 ? '' : 's'}, ${warnings} warning${warnings === 1 ? '' : 's'}: see Problems.`);
      },
    });
    registry.registerCommand(AelCommandIds.dryRun, {
      ...enabled,
      execute: async () => {
        const doc = this.current();
        if (!doc) return;
        const channel = this.outputs.getChannel('AEL');
        channel.show({ preserveFocus: true });
        channel.appendLine(`Dry run of ${doc.path} (synthesized results; nothing is read, written or sent)…`);
        const result = await this.service.dryRun(doc.text);
        if (!result.ok) {
          channel.appendLine(`Did not run: ${result.message}`);
          for (const d of result.diagnostics ?? []) channel.appendLine(`  ${d.line}:${d.col} ${d.code} ${d.message}`);
          return;
        }
        channel.appendLine(`Run ${result.runId}: ${result.status}${result.error ? ` (${result.error})` : ''}`);
        if (result.outputs !== null && result.outputs !== undefined) channel.appendLine(JSON.stringify(result.outputs, null, 2));
      },
    });
    registry.registerCommand(AelCommandIds.openInApp, {
      ...enabled,
      execute: async () => {
        const doc = this.current();
        if (doc) await this.service.openInApp({ target: 'workflow', path: doc.path });
      },
    });
    registry.registerCommand(AelCommandIds.approvals, { execute: () => this.service.openInApp({ target: 'approvals' }) });
  }

  registerMenus(menus: MenuModelRegistry): void {
    const group = [...EDITOR_CONTEXT_MENU, '0_ael'];
    menus.registerMenuAction(group, { commandId: AelCommandIds.check.id, order: '1', when: WHEN_AEL });
    menus.registerMenuAction(group, { commandId: AelCommandIds.dryRun.id, order: '2', when: WHEN_AEL });
    menus.registerMenuAction(group, { commandId: AelCommandIds.openInApp.id, order: '3', when: WHEN_AEL });
  }
}

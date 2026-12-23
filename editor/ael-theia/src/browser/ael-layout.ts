// The editor's first layout: the Explorer open on the left, so the folder the person opened
// is in view. Theia calls this only when there is no stored layout to restore.
import { inject, injectable } from '@theia/core/shared/inversify';
import type { FrontendApplicationContribution } from '@theia/core/lib/browser';
import { FileNavigatorContribution } from '@theia/navigator/lib/browser/navigator-contribution';

@injectable()
export class AelLayout implements FrontendApplicationContribution {
  @inject(FileNavigatorContribution) protected readonly navigator!: FileNavigatorContribution;

  async initializeLayout(): Promise<void> {
    await this.navigator.openView({ activate: false, reveal: true });
  }
}

// Every capability contract the engine ships names an icon the app draws (components/tool-icon.tsx).
import { describe, expect, it } from 'vitest';
import { TOOL_ICON_NAMES } from '../../../src/renderer/src/components/tool-icon';

type Manifest = { capabilities?: { name: string; ui?: { icon?: string } }[] };
const manifests = import.meta.glob<Manifest>('../../../../engine/src/ael/capabilities/manifests/*.json', { eager: true, import: 'default' });

describe('tool icons', () => {
  it('draws the icon of every built-in capability', () => {
    expect(Object.keys(manifests).length).toBeGreaterThan(10);
    const missing = Object.values(manifests)
      .flatMap((manifest) => manifest.capabilities ?? [])
      .filter((c) => c.ui?.icon && !TOOL_ICON_NAMES.includes(c.ui.icon))
      .map((c) => `${c.name}: ${c.ui?.icon}`);
    expect(missing).toEqual([]);
  });
});

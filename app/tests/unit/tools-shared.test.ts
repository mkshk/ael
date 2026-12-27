// A workflow's name as the name of a saved tool (shared/assistant.ts, used by the Tasks screen and Tools).
import { describe, expect, it } from 'vitest';
import { ToolNameSchema, toolNameOf } from '../../src/shared/assistant';

describe('toolNameOf', () => {
  it('turns a workflow name into a tool name the engine accepts', () => {
    for (const [name, expected] of [
      ['sort_files', 'sort_files'],
      ['SortFiles', 'sort_files'],
      ['summarize-meeting notes', 'summarize_meeting_notes'],
      ['2nd_pass', 'nd_pass'],
      ['__', 'my_tool'],
      ['ÜberTool', 'ber_tool'],
      ['x'.repeat(80), 'x'.repeat(64)],
    ] as const) {
      expect(toolNameOf(name)).toBe(expected);
      expect(ToolNameSchema.safeParse(toolNameOf(name)).success).toBe(true);
    }
  });
});

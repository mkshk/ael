import { describe, expect, it } from 'vitest';
import { messages, t } from '../../src/renderer/src/i18n';
import { engineStates } from '../../src/shared/ipc';

describe('i18n', () => {
  it('has a label for every engine state', () => {
    for (const state of engineStates) expect(messages[`engine.state.${state}`], state).toBeTruthy();
  });

  it('fills in variables and leaves unknown ones visible', () => {
    expect(t('engine.version', { version: '0.7.0', irVersion: 'ael-ir/1' })).toBe('Engine 0.7.0, ael-ir/1');
    expect(t('engine.pid')).toBe('Process {pid}');
  });
});

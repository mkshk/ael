import { describe, expect, it } from 'vitest';
import { modelsSection, sameModels, splitModels, withModels } from '../../../src/main/setup/policy-models';

const section = modelsSection({
  url: 'http://127.0.0.1:52123',
  roles: { default: 'qwen3.5:9b-q4_K_M', vision: 'qwen3.5:9b-q4_K_M', coder: 'qwen2.5-coder:7b-instruct-q4_K_M', embed: 'qwen3-embedding:0.6b-q8_0' },
  chatOptions: { num_ctx: 8192 },
  tier: 'T1',
  catalogVersion: '2026.12.23',
});

const POLICY = `# My policy
[permissions]
"filesystem.read" = ["/home/me/docs"]

# old models
[models]
provider = "ollama"
url = "http://127.0.0.1:11434"

[models.roles]
default = "llama3"

[approvals]
capabilities = ["filesystem.write"]
note = """
[models] in a string is not a header
"""
`;

describe('modelsSection', () => {
  it('names each role once, with the tier context size and no options for embeddings', () => {
    expect(section).toBe(
      [
        '# Model roles, written by AEL setup for tier T1 (catalog 2026.12.23).',
        '# Workflows name roles, never models. Change them here, or run setup again.',
        '[models]',
        'provider = "ollama"',
        'url = "http://127.0.0.1:52123"',
        'options = { num_ctx = 8192 }',
        '',
        '[models.roles]',
        'default = "qwen3.5:9b-q4_K_M"',
        'vision = "qwen3.5:9b-q4_K_M"',
        'coder = "qwen2.5-coder:7b-instruct-q4_K_M"',
        'embed = { model = "qwen3-embedding:0.6b-q8_0", options = {} }',
        '',
      ].join('\n'),
    );
  });

  it('refuses option names and values it cannot write safely', () => {
    const base = { url: 'http://x', roles: { default: 'a:b' }, tier: 'T0', catalogVersion: 'v' };
    expect(() => modelsSection({ ...base, chatOptions: { 'bad key': 1 } })).toThrow();
    expect(() => modelsSection({ ...base, chatOptions: { nested: { a: 1 } } })).toThrow();
  });
});

describe('splitModels and withModels', () => {
  it('finds every [models] table with the comments above it, and nothing in strings', () => {
    const { section: found, rest } = splitModels(POLICY);
    expect(found).toContain('# old models\n[models]');
    expect(found).toContain('default = "llama3"');
    expect(found).not.toContain('[approvals]');
    expect(rest.join('\n')).toContain('[models] in a string is not a header');
    expect(rest.join('\n')).toContain('[permissions]');
  });

  it('replaces the section where it was and keeps the rest as written', () => {
    const { text, before } = withModels(POLICY, section);
    expect(before).toContain('url = "http://127.0.0.1:11434"');
    expect(text).not.toContain('llama3');
    expect(text).not.toContain('# old models');
    expect(text.indexOf('[permissions]')).toBeLessThan(text.indexOf('[models]'));
    expect(text.indexOf('[models.roles]')).toBeLessThan(text.indexOf('[approvals]'));
    expect(text).toContain('note = """\n[models] in a string is not a header\n"""');
    expect(sameModels(text, section)).toBe(true);
    expect(withModels(text, section).text).toBe(text); // applying twice changes nothing
  });

  it('appends the section to a policy without one', () => {
    const { text, before } = withModels('[permissions]\n"filesystem.read" = []\n', section);
    expect(before).toBeNull();
    expect(text).toBe(`[permissions]\n"filesystem.read" = []\n\n${section}`);
    expect(withModels('', section).text).toBe(section);
  });

  it('compares sections without their comments', () => {
    expect(sameModels(POLICY, section)).toBe(false);
    expect(sameModels(withModels(POLICY, section).text, section.replace('tier T1', 'tier T2'))).toBe(true);
  });
});

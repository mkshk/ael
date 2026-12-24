import { describe, expect, it } from 'vitest';
import editorNode from '../../../../editor/workspace/node.json';
import enginePins from '../../../../scripts/bundle/pins.json';
import { chatOptions, modelCatalog, modelsOf, rolesFor, runtimeCatalog, TARGETS, targetOf, unpackedSize } from '../../../src/main/setup/catalog';

describe('the bundled catalogs', () => {
  it('pin every model by size and digest', () => {
    for (const [name, model] of Object.entries(modelCatalog.models)) {
      expect(model.size_bytes, name).toBeGreaterThan(0);
      expect(model.manifest, name).toMatch(/^sha256:[0-9a-f]{64}$/);
      expect(model.weights, name).toMatch(/^sha256:[0-9a-f]{64}$/);
    }
  });

  it('give every tier a recommended and a minimal plan with a default and an embedding model', () => {
    for (const tier of ['T0', 'T1', 'T2', 'T3'] as const) {
      for (const choice of ['recommended', 'minimal'] as const) {
        const roles = rolesFor(tier, choice, undefined);
        expect(roles.default, `${tier} ${choice}`).toBeTruthy();
        expect(modelCatalog.models[roles.embed!]?.uses, `${tier} ${choice}`).toContain('embed');
      }
      expect(chatOptions(tier).num_ctx).toBeGreaterThanOrEqual(4096);
    }
    expect(modelCatalog.tiers.T1.minimal.postgres).toBe(false);
    expect(modelCatalog.tiers.T1.recommended.postgres).toBe(true);
  });

  it('pin Ollama and PostgreSQL for every target, from GitHub releases', () => {
    for (const target of TARGETS) {
      for (const spec of [runtimeCatalog.ollama.targets[target], runtimeCatalog.postgres.targets[target]]) {
        expect(spec.url).toMatch(/^https:\/\/github\.com\/[^/]+\/[^/]+\/releases\/download\//);
        expect(spec.sha256).toMatch(/^[0-9a-f]{64}$/);
        expect(unpackedSize(spec)).toBeGreaterThan(spec.size_bytes);
      }
    }
    expect(runtimeCatalog.pgvector.commit).toMatch(/^[0-9a-f]{40}$/);
  });

  it('pin the Workspace runtimes for every target: Node.js from nodejs.org, uv and CPython from GitHub releases', () => {
    const { node, uv, python } = runtimeCatalog.workspace;
    for (const target of TARGETS) {
      expect(node.targets[target].url).toBe(`https://nodejs.org/dist/v${node.version}/${node.targets[target].asset}`);
      for (const spec of [uv.targets[target], python.targets[target]]) expect(spec.url).toMatch(/^https:\/\/github\.com\/astral-sh\/[^/]+\/releases\/download\//);
      for (const spec of [node.targets[target], uv.targets[target], python.targets[target]]) {
        expect(spec.sha256).toMatch(/^[0-9a-f]{64}$/);
        expect(spec.size_bytes).toBeGreaterThan(1_000_000);
      }
    }
  });

  it('use the same Node.js as the editor server, and the same CPython as the engine', () => {
    const { node, python } = runtimeCatalog.workspace;
    expect(node.version).toBe(editorNode.version);
    for (const target of TARGETS) {
      expect(node.targets[target].sha256).toBe(editorNode.archives[target].sha256);
      expect(node.targets[target].size_bytes).toBe(editorNode.archives[target].size_bytes);
      expect(python.targets[target].sha256).toBe(enginePins.targets[target].sha256);
    }
    expect([python.version, python.tag]).toEqual([enginePins.python.version, enginePins.python.release]);
  });
});

describe('targetOf', () => {
  it('knows the four desktop targets and nothing else', () => {
    expect(targetOf('linux', 'x64')).toBe('linux-x64');
    expect(targetOf('win32', 'x64')).toBe('win-x64');
    expect(targetOf('darwin', 'x64')).toBe('mac-x64');
    expect(targetOf('darwin', 'arm64')).toBe('mac-arm64');
    expect(targetOf('linux', 'arm64')).toBeNull();
    expect(targetOf('win32', 'arm64')).toBeNull();
  });
});

describe('rolesFor and modelsOf', () => {
  it('takes custom roles from the catalog only, and needs default and embed', () => {
    const embed = 'qwen3-embedding:0.6b-q8_0';
    expect(rolesFor('T1', 'custom', { default: 'qwen3:1.7b-q4_K_M', vision: null, embed })).toEqual({ default: 'qwen3:1.7b-q4_K_M', embed });
    expect(() => rolesFor('T1', 'custom', { default: 'llama3:latest', embed })).toThrow('not in the model catalog');
    expect(() => rolesFor('T1', 'custom', { default: 'qwen3:1.7b-q4_K_M' })).toThrow('embedding');
    expect(() => rolesFor('T1', 'custom', { default: embed, embed: 'qwen3:1.7b-q4_K_M' })).toThrow('does not make embeddings');
  });

  it('lists each model once, in role order', () => {
    expect(modelsOf({ embed: 'e:1', vision: 'a:1', default: 'a:1', coder: 'c:1' })).toEqual(['a:1', 'c:1', 'e:1']);
  });
});

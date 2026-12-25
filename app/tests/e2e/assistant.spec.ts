// The Assistant (main/assistant.ts; docs/decisions/0015, items 1, 12 and 13), with a scripted planner model:
// an objective drafted (a first attempt that does not check, then a repair), the plan card with each step's
// effect and permissions against the policy, a dry run recorded on the objective, "Edit as AEL", a tool built
// and saved with the version it gets, its versions in Tools with one brought back, and the history cleared.
import http from 'node:http';
import { expect, test } from '@playwright/test';
import { engineState, launchDemo, nav, screenshots } from './helpers';

const SOURCE = `workflow notes_digest {
  description: "Copy a notes file into out/digest.txt and tidy the old one away"

  input {
    notes: Path
  }

  permissions {
    filesystem.read: [input.notes]
    filesystem.write: ["out/digest.txt"]
    filesystem.delete: ["data/old-digest.txt"]
  }

  step text {
    use filesystem.read
    description: "Read the notes"
    path: input.notes
  }

  step saved {
    use filesystem.write
    description: "Write the digest"
    path: "out/digest.txt"
    content: text.content
  }

  step tidied {
    use filesystem.delete
    description: "Delete the old digest"
    path: "data/old-digest.txt"
  }

  output {
    written: Bool = true
  }
}
`;

const BROKEN = SOURCE.replace('use filesystem.read', 'use filesystem.reed');

/** A planner model: the first reply of a conversation does not check, the repair does (as Ollama's /api/chat). */
async function scriptedPlanner(): Promise<{ url: string; close(): Promise<void> }> {
  const server = http.createServer((req, res) => {
    let text = '';
    req.on('data', (chunk: Buffer) => (text += chunk.toString('utf8')));
    req.on('end', () => {
      const route = `${req.method} ${req.url?.split('?')[0]}`;
      res.setHeader('content-type', 'application/json');
      if (route === 'GET /api/version') return res.end(JSON.stringify({ version: '0.40.25' }));
      if (route === 'GET /api/tags') return res.end(JSON.stringify({ models: [{ name: 'scripted-planner:1', model: 'scripted-planner:1', size: 1, digest: 'f'.repeat(64) }] }));
      if (route !== 'POST /api/chat') {
        res.statusCode = 404;
        return res.end(JSON.stringify({ error: 'not found' }));
      }
      const body = JSON.parse(text) as { model: string; messages: { role: string }[] };
      const repair = body.messages.some((m) => m.role === 'assistant');
      const content = `Here is the workflow.\n\n\`\`\`ael\n${repair ? SOURCE : BROKEN}\`\`\`\n`;
      res.end(JSON.stringify({ model: body.model, message: { role: 'assistant', content }, done: true, done_reason: 'stop', prompt_eval_count: 100, eval_count: 200 }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as { port: number };
  return { url: `http://127.0.0.1:${port}`, close: () => new Promise<void>((resolve) => server.close(() => resolve())) };
}

test('the Assistant: a draft repaired, its plan card, a dry run, Edit as AEL, a tool saved and brought back, the history', async () => {
  test.setTimeout(240_000);
  const planner = await scriptedPlanner();
  try {
    const { app, page } = await launchDemo({ policyExtra: `[models]\nurl = "${planner.url}"\n\n[models.roles]\nplanner = "scripted-planner:1"` });
    await expect(engineState(page)).toHaveAttribute('data-state', 'ready', { timeout: 60_000 });
    await nav(page).getByRole('link', { name: 'Assistant' }).click();
    const screen = page.getByTestId('assistant-screen');
    await expect(screen.getByTestId('assistant-history')).toContainText('What you ask for is kept here');
    const composer = screen.getByTestId('assistant-composer');

    // ---- A task: drafted, the first attempt repaired.
    await composer.getByTestId('assistant-objective').fill('Copy my notes into a digest and delete the old digest');
    await composer.getByTestId('assistant-draft').click();
    await expect(composer).toHaveAttribute('data-status', 'ready', { timeout: 60_000 });
    await expect(composer.getByTestId('assistant-attempt')).toHaveCount(2);
    await expect(composer.getByTestId('assistant-attempt').first()).toContainText('fixing');
    await expect(screen.locator('[data-testid="assistant-item"][data-status="ready"]')).toHaveCount(1);

    // ---- The plan card: each step, its effect, and the permissions marked against the policy.
    const card = composer.getByTestId('plan-card');
    await expect(card).toHaveAttribute('data-workflow', 'notes_digest');
    await expect(card.getByTestId('plan-step')).toHaveCount(3);
    await expect(card.locator('[data-testid="plan-step"][data-step="text"] [data-effect="read"]')).toBeVisible();
    await expect(card.locator('[data-testid="plan-step"][data-step="tidied"] [data-effect="irreversible"]')).toBeVisible();
    await expect(card.locator('[data-testid="plan-step"][data-step="text"] [data-testid="plan-need"]')).toHaveAttribute('data-granted', 'depends');
    await expect(card.locator('[data-testid="plan-step"][data-step="tidied"] [data-testid="plan-need"]')).toHaveAttribute('data-granted', 'missing');
    await expect(card.locator('[data-testid="plan-step"][data-step="saved"] [data-testid="plan-step-approval"]')).toBeVisible();
    await expect(card.getByTestId('plan-missing')).toBeVisible();
    await screenshots(app, page, 'assistant-plan');

    // ---- A dry run, recorded on the objective.
    await composer.getByTestId('assistant-dry-run').click();
    const dialog = page.getByTestId('assistant-run-dialog');
    await dialog.getByRole('textbox', { name: /^notes/ }).fill('data/notes.txt');
    await dialog.getByTestId('assistant-run-start').click();
    await expect(page).toHaveURL(/#\/runs\/[A-Za-z0-9_-]+/);
    await nav(page).getByRole('link', { name: 'Assistant' }).click();
    await screen.locator('[data-testid="assistant-item"] button').first().click();
    await expect(composer.getByTestId('assistant-run-link')).toHaveText('Dry run');

    // ---- Edit as AEL: a new document in the editor, with the draft in it.
    await composer.getByTestId('assistant-edit').click();
    await expect(page).toHaveURL(/#\/editor\?doc=/);
    await expect(page.locator('.cm-content')).toContainText('workflow notes_digest', { timeout: 30_000 });

    // ---- A tool: built, shown with the version it gets, saved.
    await nav(page).getByRole('link', { name: 'Assistant' }).click();
    await screen.getByTestId('assistant-new').click();
    await composer.getByRole('radio', { name: 'Build a tool' }).click();
    await composer.getByTestId('assistant-objective').fill('A tool that copies a notes file into a digest');
    await composer.getByTestId('assistant-draft').click();
    await expect(composer).toHaveAttribute('data-status', 'ready', { timeout: 60_000 });
    const save = composer.getByTestId('save-tool');
    await expect(save.getByTestId('save-tool-name')).toHaveValue('notes_digest');
    await save.getByTestId('save-tool-title').fill('Notes digest');
    await expect(save.getByTestId('save-tool-version')).toHaveAttribute('data-change', 'new');
    await expect(save.getByTestId('save-tool-version')).toContainText('version 1.0.0');
    await screenshots(app, page, 'assistant-tool');
    await save.getByTestId('save-tool-save').click();
    await expect(save.getByTestId('save-tool-saved')).toContainText('Saved notes_digest 1.0.0');
    await expect(save.getByTestId('save-tool-version')).toHaveAttribute('data-change', 'same');

    // A second version, then the first brought back from Tools.
    const second = await page.evaluate((source) => window.ael.tools.save({ tool: { name: 'notes_digest', source: source.replace('tidy the old one away', 'remove the old one') } }), SOURCE);
    expect(second).toMatchObject({ ok: true, value: { version: '1.0.1' } });
    await save.getByRole('link', { name: 'Open in Tools' }).click();
    const tool = page.locator('[data-testid="tool-card"][data-tool="tool.notes_digest"]');
    await tool.getByTestId('tool-versions-open').click();
    const versions = page.getByTestId('tool-versions');
    await expect(versions.getByTestId('tool-version')).toHaveCount(2);
    await versions.locator('[data-testid="tool-version"][data-version="1.0.0"]').click();
    await expect(versions.getByTestId('tool-version-source')).toContainText('tidy the old one away');
    await screenshots(app, page, 'tools-versions');
    await versions.getByTestId('tool-version-restore').click();
    await expect(versions.getByTestId('tool-version-restored')).toContainText('Brought back as version 1.0.2');
    await expect(versions.getByTestId('tool-version')).toHaveCount(3);
    await page.keyboard.press('Escape');

    // ---- The history: one deleted, then all.
    await nav(page).getByRole('link', { name: 'Assistant' }).click();
    const items = screen.getByTestId('assistant-item');
    await expect(items).toHaveCount(2);
    await items.first().hover();
    await items.first().getByTestId('assistant-remove').click();
    await expect(items).toHaveCount(1);
    await screen.getByTestId('assistant-clear').click();
    await page.getByTestId('assistant-clear-yes').click();
    await expect(items).toHaveCount(0);
  } finally {
    await planner.close();
  }
});

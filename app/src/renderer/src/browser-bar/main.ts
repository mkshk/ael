// The bar of a task's browser window (../../browser-bar.html, src/main/browsing/window.ts): which task has the
// window and who drives it, what the agent is doing, and Take over, Hand back and Stop. Stop and Take over need no
// click check: they only take the window from the agent. Hand back answers the task's question, so the main process
// takes it only right after a real click or key press in this bar.
import './bar.css';
import type { BarState } from '../../../shared/browsing';

const $ = <T extends HTMLElement>(id: string): T => document.getElementById(id) as T;
const label = $<HTMLElement>('label');
const status = $<HTMLElement>('status');
const address = $<HTMLInputElement>('address');
const tabs = $<HTMLSelectElement>('tabs');
const take = $<HTMLButtonElement>('take');
const hand = $<HTMLButtonElement>('hand');
const stop = $<HTMLButtonElement>('stop');
const back = $<HTMLButtonElement>('back');
const reload = $<HTMLButtonElement>('reload');
const form = $<HTMLFormElement>('go');
const shield = $<HTMLElement>('shield');

let state: BarState | null = null;
let editing = false;

function render(): void {
  if (!state) return;
  // In Chrome or Edge the bar is a small window of its own beside the browser's: no address, tabs or shield there.
  document.body.className = state.browser === 'ael' ? state.mode : `${state.mode} external`;
  label.textContent = state.label;
  document.title = `AEL browser · ${state.label}`;
  status.textContent =
    state.mode === 'person'
      ? (state.reason ?? 'You have the window.') + (state.handoff ? ' Press Done, hand back when you are done.' : '')
      : `AEL is working${state.browser === 'ael' ? '' : ' in the window below'}: ${state.status}`;
  status.title = status.textContent;
  address.readOnly = state.mode !== 'person';
  if (!editing) address.value = state.url;
  tabs.replaceChildren(
    ...state.tabs.map((t) => {
      const option = document.createElement('option');
      option.value = t.id;
      option.textContent = t.title || t.url || 'New tab';
      option.selected = t.active;
      return option;
    }),
  );
  tabs.hidden = state.tabs.length < 2;
  tabs.disabled = state.mode !== 'person';
  hand.textContent = state.handoff ? 'Done, hand back' : 'Hand back';
}

function fail(message: string): void {
  status.textContent = message;
  status.title = message;
}

async function call(button: HTMLButtonElement | null, work: () => Promise<{ ok: boolean; error?: { message: string } }>): Promise<void> {
  if (button) button.disabled = true;
  try {
    const result = await work();
    if (!result.ok) fail(result.error?.message ?? 'That did not work.');
  } finally {
    if (button) button.disabled = false;
  }
}

take.addEventListener('click', () => void call(take, () => window.ael.bar.takeOver()));
hand.addEventListener('click', () => void call(hand, () => window.ael.bar.handBack({ note: null })));
stop.addEventListener('click', () => {
  stop.textContent = 'Stopping';
  void call(stop, () => window.ael.bar.stop());
});
back.addEventListener('click', () => void call(back, () => window.ael.bar.action({ back: true })));
reload.addEventListener('click', () => void call(reload, () => window.ael.bar.action({ reload: true })));
tabs.addEventListener('change', () => void call(null, () => window.ael.bar.action({ tab: tabs.value })));
address.addEventListener('focus', () => {
  editing = !address.readOnly;
  if (editing) address.select();
});
address.addEventListener('blur', () => {
  editing = false;
  render();
});
form.addEventListener('submit', (event) => {
  event.preventDefault();
  const go = address.value.trim();
  if (!go || address.readOnly) return;
  address.blur();
  void call(null, () => window.ael.bar.action({ go }));
});

// A click on the page while the agent drives shows why nothing happens.
let hintTimer: ReturnType<typeof setTimeout> | undefined;
shield.addEventListener('mousedown', () => {
  shield.classList.add('hint');
  clearTimeout(hintTimer);
  hintTimer = setTimeout(() => shield.classList.remove('hint'), 2500);
});

void window.ael.bar.state().then((result) => {
  if (result.ok) {
    state = result.value;
    render();
  }
});
window.ael.bar.onChange((next) => {
  state = next;
  render();
});

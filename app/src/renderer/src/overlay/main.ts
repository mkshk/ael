// The computer-use banner (../../overlay.html, src/main/computer/overlay.ts): what is in control, until
// when, and Stop. Stop needs no presence check: stopping only takes permission away.
import './overlay.css';
import type { ComputerInfo } from '../../../shared/computer';

const text = document.getElementById('text') as HTMLElement;
const stop = document.getElementById('stop') as HTMLButtonElement;
const hotkey = document.getElementById('hotkey') as HTMLElement;

/** Electron's accelerator, as people read it on this platform. */
function keyLabel(accelerator: string, platform: string): string {
  const mac = platform === 'darwin';
  return accelerator
    .split('+')
    .map((k) => (k === 'Control' ? (mac ? '⌃' : 'Ctrl') : k === 'Alt' ? (mac ? '⌥' : 'Alt') : k === 'Shift' ? (mac ? '⇧' : 'Shift') : k === 'Escape' ? 'Esc' : k))
    .join(mac ? '' : '+');
}

let info: ComputerInfo | null = null;

function render(): void {
  if (!info) return;
  const sessions = info.sessions;
  const ends = sessions.length ? Math.max(...sessions.map((s) => s.endsAt)) : Date.now();
  const minutes = Math.max(0, Math.ceil((ends - Date.now()) / 60_000));
  const runs = sessions.length === 1 ? `run ${sessions[0]!.runId.slice(0, 8)}` : `${sessions.length} runs`;
  text.textContent = `AEL is controlling this computer (${runs}) · ends in ${minutes} min`;
  hotkey.textContent = info.hotkeyRegistered ? keyLabel(info.hotkey, info.platform) : '';
}

stop.addEventListener('click', () => {
  stop.disabled = true;
  stop.textContent = 'Stopping';
  void window.ael.computer.stop();
});

void window.ael.computer.info().then((result) => {
  if (result.ok) {
    info = result.value;
    render();
  }
});
window.ael.computer.onChange((next) => {
  info = next;
  render();
});
setInterval(render, 15_000);

import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { app, BrowserWindow } from 'electron';

import { installNativeDragInitiationProbe } from './native-drag-bridge.js';

const PROBE_ARGUMENT = '--overlook-native-drag-probe';
const TRACE_PREFIX = 'overlook-drag-probe:';
const CHROMIUM_PHASES = new Set(['click', 'dragstart', 'dragend']);

const CONTROL_SCRIPT = `
const button = document.getElementById('control');
button.addEventListener('click', () => console.log('click'));
button.addEventListener('dragstart', (event) => {
  event.dataTransfer.effectAllowed = 'copy';
  event.dataTransfer.setData('application/x-overlook-probe-control', 'probe');
  console.log('dragstart');
});
button.addEventListener('dragend', () => console.log('dragend'));
document.addEventListener('dragover', (event) => event.preventDefault());
document.addEventListener('drop', (event) => event.preventDefault());
`;

function probePage(): string {
  const scriptHash = createHash('sha256').update(CONTROL_SCRIPT).digest('base64');
  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'sha256-${scriptHash}'">
<title>Overlook drag initiation probe</title>
<style>
  body { margin: 24px; font: 15px system-ui; color-scheme: light dark; color: CanvasText; background: Canvas; }
  h1 { font-size: 20px; }
  button { font: inherit; padding: 12px 16px; }
</style>
</head>
<body>
<h1>Drag initiation probe</h1>
<p>Drag the AppKit surface below. After each cancellation, click or drag this Chromium control.</p>
<button id="control" type="button" draggable="true">Chromium drag control</button>
<script>${CONTROL_SCRIPT}</script>
</body>
</html>`;
  return `data:text/html;charset=utf-8,${encodeURIComponent(html)}`;
}

export function nativeDragProbeProfileIfRequested(): string | undefined {
  if (!process.argv.includes(PROBE_ARGUMENT)) return undefined;
  if (process.platform !== 'darwin' || !app.isPackaged) {
    throw new Error('The native drag initiation probe requires a signed, packaged macOS build.');
  }
  const profile = mkdtempSync(join(tmpdir(), 'overlook-native-drag-probe-'));
  app.once('quit', () => rmSync(profile, { recursive: true, force: true }));
  return profile;
}

export async function runNativeDragInitiationProbe(): Promise<void> {
  const probe = new BrowserWindow({
    title: 'Overlook drag initiation probe',
    width: 680,
    height: 420,
    useContentSize: true,
    resizable: false,
    show: false,
    webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false },
  });
  probe.on('closed', () => app.quit());
  probe.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  probe.webContents.on('will-navigate', (event) => event.preventDefault());
  probe.webContents.on('console-message', ({ message }) => {
    if (CHROMIUM_PHASES.has(message)) console.log(TRACE_PREFIX + JSON.stringify({ layer: 'chromium', phase: message }));
  });
  try {
    await probe.loadURL(probePage());
    if (!installNativeDragInitiationProbe(probe.getNativeWindowHandle())) {
      throw new Error('The signed AppKit drag surface could not be installed.');
    }
    console.log(
      TRACE_PREFIX +
        JSON.stringify({
          layer: 'electron',
          phase: 'ready',
          version: app.getVersion(),
          electron: process.versions.electron,
          arch: process.arch,
        }),
    );
    probe.show();
  } catch (error) {
    console.error(TRACE_PREFIX + JSON.stringify({ layer: 'electron', phase: 'error', error: String(error) }));
    app.exit(1);
  }
}

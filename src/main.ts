import { mount } from 'svelte';
import './app.css';
import App from './App.svelte';
import { app } from './state.svelte';
import { python } from './python/client';
import { navigation } from './editor/setup';
import { registerSqlCompletions } from './editor/sql';
import { revealers } from './editor/models';
import { terminal } from './terminal/instance';

document.documentElement.dataset.theme = app.settings.theme;
navigation.notify = (text) => app.toast('info', text);
navigation.open = (path, line, column) => {
  app.open(path);
  setTimeout(() => revealers.get(path)?.(line, column), 300);
};
const runnerMode = new URLSearchParams(location.search).get('pair') === 'runner';
if (runnerMode) {
  // PairPal (Accord) embeds pycode to run code in the host's browser: no window, no samples.
  void import('./pair/runner');
} else {
  registerSqlCompletions();
  mount(App, { target: document.getElementById('app')! });
  app.start();
}

// Hosted build: the service worker makes pycode work offline and enables
// clean Ctrl+C / input() (it marks the page cross-origin isolated).
if (!runnerMode && import.meta.env.MODE !== 'single' && 'serviceWorker' in navigator && location.protocol.startsWith('http') && !import.meta.env.DEV) {
  let switching = false;
  navigator.serviceWorker.addEventListener('controllerchange', async () => {
    if (!switching) return;
    await app.flushAll();
    location.reload();
  });
  navigator.serviceWorker
    .register('./sw.js')
    .then((reg) => {
      // First visit: reload once so the page is served by the service worker.
      if (!crossOriginIsolated && !sessionStorage.getItem('pycode:coi-reload')) {
        navigator.serviceWorker.ready.then(() => {
          sessionStorage.setItem('pycode:coi-reload', '1');
          location.reload();
        });
      }
      // A new version is downloaded in the background; offer it instead of switching mid-lesson.
      const offer = () => {
        if (reg.waiting && navigator.serviceWorker.controller) {
          app.updateReady = () => {
            switching = true;
            reg.waiting?.postMessage('skip-waiting');
          };
        }
      };
      offer();
      reg.addEventListener('updatefound', () => {
        reg.installing?.addEventListener('statechange', offer);
      });
      const check = () => reg.update().catch(() => {});
      setInterval(check, 60 * 60_000);
      document.addEventListener('visibilitychange', () => document.visibilityState === 'visible' && check());
    })
    .catch(() => {});
}

// Files in folders opened from the computer may change in other programs.
window.addEventListener('focus', () => app.checkLocalChanges());

// Save unsaved work if the tab is hidden or closed, and warn before closing with unsaved changes.
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden') app.flushAll();
});
window.addEventListener('pagehide', () => app.flushAll());
window.addEventListener('beforeunload', (e) => {
  if (app.tabs.some((t) => t.dirty)) {
    app.flushAll();
    e.preventDefault();
  }
});

// Used by the automated tests and handy in the browser console.
(window as any).pycode = { app, python, terminal };

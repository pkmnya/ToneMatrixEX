/**
 * main.ts — application entry point
 */

import './style.css';
import { App } from './ui/App';
import { initI18n } from './core/i18n';

import { appStore } from './core/AppStore';
import { ProjectSerializer } from './codec/ProjectSerializer';
import { SessionRecovery } from './core/SessionRecovery';
import { audioEngine } from './audio/AudioEngine';
import { registerServiceWorker } from './core/serviceWorker';
async function bootstrap() {

  await initI18n();
  const root = document.getElementById('app');
  if (!root) throw new Error('#app element not found');

  const app = new App(root);

  const recovery = new SessionRecovery({
    storage: () => sessionStorage,
    capture: () => ({ version: 1, project: ProjectSerializer.serialize(appStore.getAll()), draft: app.getCodecDraft() }),
    loadProject: code => app.loadProject(code, null),
    restoreDraft: draft => app.restoreCodecDraft(draft),
    recoverAudio: () => audioEngine.recoverAfterBackground(),
    isNativeDialogOpen: () => app.isNativeDialogOpen,
    reload: () => location.reload(),
    notify: reason => app.showRecoveryWarning(reason),
    document, window,
  });
  app.onProjectCommitted = () => recovery.acceptCurrentProject();
  const lifetime = new AbortController();
  // Register before asynchronous sample restoration can yield to an HMR update.
  import.meta.hot?.dispose(() => { recovery.save(); lifetime.abort(); recovery.destroy(); app.destroy(); });
  await recovery.restore();
  if (lifetime.signal.aborted) return;
  recovery.start();

  // Development and packaged desktop assets must not install a stale web cache.
  if (import.meta.env.PROD && import.meta.env.VITE_DESKTOP_BUILD !== 'true') registerServiceWorker(lifetime.signal);
}

bootstrap();

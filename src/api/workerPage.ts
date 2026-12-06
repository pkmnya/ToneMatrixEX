import { renderAudioRequest } from './AudioRenderEngine';
import { SFX_PRESETS } from './SfxPresets';
import type { RenderRequest, RenderResultPayload } from './types';

declare global {
  interface Window {
    __TMX_RENDER__?: (request: RenderRequest) => Promise<RenderResultPayload>;
    __TMX_PRESETS__?: typeof SFX_PRESETS;
    __TMX_WORKER_READY__?: boolean;
  }
}

window.__TMX_RENDER__ = renderAudioRequest;
window.__TMX_PRESETS__ = SFX_PRESETS;
window.__TMX_WORKER_READY__ = true;

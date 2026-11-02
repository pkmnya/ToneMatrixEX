import bundledText from 'virtual:tmx-translations';
import { assetUrl } from './assets';

export type Lang = 'zh' | 'en';

let currentLang: Lang = 'zh';
const bundled: Record<string, any> = JSON.parse(bundledText);
let translations: Record<string, any> = bundled;

export async function initI18n() {
  let stored: string | null = null;
  try { stored = localStorage.getItem('tmx_lang'); } catch { /* preference storage is optional */ }
  const browserLang = navigator.language.toLowerCase().startsWith('zh') ? 'zh' : 'en';
  currentLang = stored === 'zh' || stored === 'en' ? stored : browserLang;

  try {
    const res = await fetch(assetUrl('lang.json'), { cache: 'no-cache' });
    if (!res.ok) throw new Error('Failed to load lang.json');
    const loaded = await res.json();
    if (!loaded || typeof loaded.zh !== 'object' || typeof loaded.en !== 'object') throw new Error('Invalid language data');
    translations = loaded;
  } catch (e) {
    translations = bundled;
    console.warn('Language fetch unavailable; using bundled translations:', e);
  }
  window.dispatchEvent(new CustomEvent('i18n-change'));
}
export function t(keyPath: string): string {
  const keys = keyPath.split('.');
  let current = translations[currentLang];
  for (const k of keys) {
    if (!current || typeof current !== 'object') return keyPath;
    current = current[k];
  }
  return typeof current === 'string' ? current : keyPath;
}

export function getLang(): Lang {
  return currentLang;
}

export function setLang(lang: Lang) {
  if (currentLang === lang) return;
  currentLang = lang;
  try { localStorage.setItem('tmx_lang', lang); } catch { /* keep in-memory preference */ }
  window.dispatchEvent(new CustomEvent('i18n-change'));
}

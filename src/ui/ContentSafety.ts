import { assetUrl } from '../core/assets';
import { PROJECT_LIMITS } from '../core/ProjectLimits';

export interface ShowcaseSong { name: string; path: string }
export interface ShowcaseFolder { name: string; sample: string | null; songs: ShowcaseSong[] }

/** Treat index paths as literal filenames, never as URLs or pre-encoded path segments. */
export function showcaseAudioUrl(path: unknown): string | null {
  if (typeof path !== 'string' || path.length > 1024 || /[\\\x00-\x1f\x7f]/.test(path)) return null;
  const parts = path.split('/');
  if (parts.length !== 2 || parts.some(part => !part || part === '.' || part === '..') || !/\.mp3$/i.test(parts[1])) return null;
  return assetUrl('pm/' + parts.map(encodeURIComponent).join('/'));
}

export function parseShowcaseIndex(value: unknown): ShowcaseFolder[] {
  if (!value || typeof value !== 'object' || !('folders' in value) || !Array.isArray(value.folders) || value.folders.length > 256) return [];
  const result: ShowcaseFolder[] = [];
  let songCount = 0;
  const name = (value: unknown): value is string => typeof value === 'string' && value.length > 0 && value.length <= 200;
  for (const folder of value.folders) {
    if (!folder || typeof folder !== 'object' || !name(folder.name) || !Array.isArray(folder.songs)) continue;
    const songs: ShowcaseSong[] = [];
    for (const song of folder.songs) {
      if (++songCount > 512) break;
      if (song && name(song.name) && showcaseAudioUrl(song.path)) songs.push({ name: song.name, path: song.path });
    }
    const sample = showcaseAudioUrl(folder.sample) ? folder.sample as string : null;
    if (sample || songs.length) result.push({ name: folder.name, sample, songs });
    if (songCount > 512) break;
  }
  return result;
}

/** Add load buttons only to text nodes; preserve existing anchors and formatting. */
export function enhanceProjectCodes(root: Element, buttonLabel: string): void {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
    acceptNode(node) {
      return node.parentElement?.closest('a,button,pre,script,style,textarea,.tmx-comment-code') ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT;
    },
  });
  const nodes: Text[] = [];
  while (walker.nextNode()) nodes.push(walker.currentNode as Text);
  for (const node of nodes) {
    const text = node.data;
    if ((!text.includes('TMX_v3|') && !text.includes('TMX_v4|') && !text.includes('TMX_v5|')) || text.length > PROJECT_LIMITS.maxCodeLength * 2) continue;
    const matches = [...text.matchAll(/TMX_v[345](?:\|[0-9a-zA-Z.,~=-]+)+/g)].filter(match => match[0].length <= PROJECT_LIMITS.maxCodeLength);
    if (!matches.length) continue;
    const fragment = document.createDocumentFragment();
    let offset = 0;
    for (const match of matches) {
      fragment.append(text.slice(offset, match.index));
      const wrap = document.createElement('span');
      wrap.className = 'tmx-comment-code';
      const preview = document.createElement('code');
      preview.textContent = match[0].slice(0, 15) + '…';
      const button = document.createElement('button');
      button.className = 'btn-play-code btn-accent-small';
      button.textContent = buttonLabel;
      button.dataset.code = match[0];
      wrap.append(preview, button);
      fragment.append(wrap);
      offset = match.index! + match[0].length;
    }
    fragment.append(text.slice(offset));
    node.replaceWith(fragment);
  }
}

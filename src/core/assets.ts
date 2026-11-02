/** Vite supplies /, a Pages subpath, or ./ for the packaged desktop build. */
export const assetUrl = (path: string): string => import.meta.env.BASE_URL + path;

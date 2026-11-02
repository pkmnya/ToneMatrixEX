/** Validate import budgets before allocating grids, canvases or audio nodes. */
export const PROJECT_LIMITS = {
  maxCodeLength: 64 * 1024,
  maxCompartments: 32,
  maxCells: 32 * 1024,
  maxColumns: 512,
  minPanelWidth: 200,
  maxPanelWidth: 8192,
  loadTimeoutMs: 30_000,
} as const;

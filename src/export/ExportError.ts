export class ExportError extends Error {
  constructor(readonly code: 'busy' | 'budget' | 'invalid' | 'timeout') { super(code); this.name = 'ExportError'; }
}

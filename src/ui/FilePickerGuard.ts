/** Scope native-dialog suppression to one picker interaction, including cancellation. */
export class FilePickerGuard {
  private _cleanup: (() => void) | null = null;
  get active(): boolean { return this._cleanup !== null; }

  begin(input: HTMLInputElement, host: Window = window): void {
    this.end();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = () => this.end();
    const returned = () => {
      clearTimeout(timer);
      timer = setTimeout(finish, 0);
    };
    this._cleanup = () => {
      clearTimeout(timer);
      input.removeEventListener('change', finish);
      input.removeEventListener('cancel', finish);
      host.removeEventListener('focus', returned);
      host.removeEventListener('pointerdown', finish);
    };
    input.addEventListener('change', finish);
    input.addEventListener('cancel', finish);
    host.addEventListener('focus', returned);
    // Fallback for WebViews without cancel/focus events: the next page interaction.
    host.addEventListener('pointerdown', finish);
  }

  end(): void {
    this._cleanup?.();
    this._cleanup = null;
  }
}

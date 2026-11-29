/** Render a label as trimmed text. */
export function renderLabel(text: string): string {
  return text.trim();
}

export class Widget {
  private label = 'widget';

  render(): string {
    return this.decorate(renderLabel(this.label));
  }

  decorate(text: string): string {
    return `[${text}]`;
  }
}

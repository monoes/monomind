import { renderLabel, Widget } from './widget.js';

export function showWidget(): string {
  const widget = new Widget();
  return widget.render() + renderLabel('x');
}

export function showDashboard(): string {
  return showWidget().toUpperCase();
}

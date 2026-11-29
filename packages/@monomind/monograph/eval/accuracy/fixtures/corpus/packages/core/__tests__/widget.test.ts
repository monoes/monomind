// Corpus input for the accuracy gate (#873); never run as a test.
import { renderLabel } from '../src/widget.js';

export function checkLabel(): boolean {
  return renderLabel(' a ') === 'a';
}

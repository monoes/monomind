// Corpus input for the accuracy gate (#873); never run as a test.
import { viaStar } from '../src/star.js';

export function checkStar(): boolean {
  return viaStar() === 2;
}

import { searchWeb } from '../search.js';

export function query(args, { signal }) {
  return searchWeb(args, signal);
}

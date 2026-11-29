import { fetchSource } from '../fetch.js';

export function query({ url }, { signal }) {
  return fetchSource(url, signal);
}

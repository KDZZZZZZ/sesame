import { readFileSync } from 'node:fs';

export const abuPackages = JSON.parse(readFileSync(new URL('../abu-plugins.json', import.meta.url), 'utf8'));
export const abuCases = abuPackages.flatMap(({ id: pluginId, directory, tools }) =>
  tools.map(tool => ({ pluginId, directory, ...tool })));

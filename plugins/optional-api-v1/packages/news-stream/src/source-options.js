import { readFileSync } from 'node:fs';
import { parseYaml } from '@sesame/plugin-sdk/surface';

const config=parseYaml(readFileSync(new URL('../source-options.yaml',import.meta.url),'utf8'),'source-options.yaml');
if (config.version!==1 || !config.sources || Array.isArray(config.sources)) throw new Error('Invalid news source configuration.');
export const installedAdapters = Object.freeze([...config.adapters]);
const profiles=Object.entries(config.sources);
const expanded={...config.sources};
for (const [,row] of profiles) for (const alias of row.also_used_by ?? []) {
  if (Object.hasOwn(expanded,alias)) throw new Error('Repeated news connector alias: '+alias);
  expanded[alias]=row;
}
export const sourceOptions=Object.freeze(expanded);
for (const [id,row] of Object.entries(sourceOptions)) {
  if (!/^[a-z][a-z0-9-]+$/.test(id) || !row.label || !row.profile || !row.fields ||
    !['adapter','alternative','check_entitlement','plan_required'].includes(row.status) ||
    !['none','free_tier','paid','entitlement_dependent'].includes(row.fee) || !row.docs?.startsWith('https://') ||
    !Object.entries(row.fields).every(([field,binding])=>/^[a-z][a-z0-9_]*$/.test(field) && /^[A-Z][A-Z0-9_]*$/.test(binding)))
    throw new Error('Invalid public metadata for news source '+id);
}
export function profileFor(id) {
  const row=sourceOptions[id];
  if (!row || row.status!=='adapter') throw new Error('No installed news connector profile for '+id);
  return {id:row.profile,fieldIds:Object.keys(row.fields),environment:{...row.fields},...(row.fallback_environment?{fallbackEnvironment:{...row.fallback_environment}}:{})};
}
export function configurationFields() {
  return profiles.filter(([,row])=>row.status==='adapter').flatMap(([id,row])=>
    Object.entries(row.fields).map(([field,name])=>({id:field,title:row.label+' · '+name,
      description:'由 '+id+' 的 '+row.profile+' 配置使用。保存后从宿主环境读取。',
      schema:{type:'string',minLength:1,maxLength:8192,pattern:'^[^\\r\\n\\u0000]+$',writeOnly:true},
      binding:{type:'environment',name}})));
}

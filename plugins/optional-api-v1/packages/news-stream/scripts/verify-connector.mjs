import { strict as assert } from 'node:assert';
import { isAbsolute,resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { ConnectorRegistry,connectorRegistry,operations,publicValue } from '../src/connectors/registry.js';
import '../src/connectors/installed.js';

function checkPublicSchema(schema) {
  if(!schema || typeof schema!=='object') return;
  for(const [key,value] of Object.entries(schema.properties??{})) {
    publicValue({[key]:true});
    if('default' in value) publicValue(value.default);
    checkPublicSchema(value);
  }
  for(const key of ['oneOf','anyOf','allOf']) for(const part of schema[key]??[]) checkPublicSchema(part);
  if(schema.items) checkPublicSchema(schema.items);
}
export function verifyConnector(adapter) {
  const registry=new ConnectorRegistry();
  registry.register(adapter);
  const [{description:d}]=registry.list();
  assert.match(d.id,/^[a-z][a-z0-9-]*$/);
  assert.equal(d.channelInputSchema.type,'object');
  assert.equal(d.sourceInputSchema.type,'object');
  checkPublicSchema(d.channelInputSchema);
  if(d.onDemandCapability.supported) checkPublicSchema(d.onDemandCapability.inputSchema);
  for(const operation of operations) {
    const right=d.access?.[operation];
    assert.ok(['allowed','denied','unknown'].includes(right?.status) && typeof right.basis==='string' && right.basis.trim(),d.id+' needs an explicit '+operation+' rule');
    publicValue(right.basis);
  }
  assert.ok(Number.isSafeInteger(d.maxRequestsPerMinute) && d.maxRequestsPerMinute>0,d.id+' must declare a request quota');
  if(d.transports.includes('poll')) assert.ok(d.minPollIntervalMs>0,d.id+' must declare a polling interval');
  for(const link of d.evidence.referenceUrls) {const url=new URL(link);url.hash='';publicValue(url.href);}
  assert.ok(d.historyCapability.supported || !d.historyCapability.timeBases.length,'unsupported history may not advertise time bases');
  return {id:d.id,transports:d.transports,history:d.historyCapability.supported,onDemand:d.onDemandCapability.supported};
}
if(process.argv[1] && pathToFileURL(resolve(process.argv[1])).href===import.meta.url) {
  const inputs=process.argv.slice(2);
  const candidates=[];
  for(const path of inputs) {
    assert.ok(isAbsolute(path),'Pass a trusted absolute local adapter path.');
    const module=await import(pathToFileURL(path));
    candidates.push(module.connector??module.default);
  }
  const checked=(inputs.length?candidates:connectorRegistry.list().map(e=>e.adapter)).map(verifyConnector);
  console.log(JSON.stringify({verified:checked.length,connectors:checked},null,2));
}

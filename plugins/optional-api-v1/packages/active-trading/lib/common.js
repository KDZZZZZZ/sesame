import { digest } from '@sesame/plugin-sdk/protocol';
import { Decimal } from '@sesame/plugin-sdk/decimal';

export { digest, Decimal };
export function demand(test, code, message) {
  if (!test) throw Object.assign(new Error(message), { code });
}
export function identifier(value, name) {
  demand(typeof value === 'string' && /^[A-Za-z0-9_.:-]{1,160}$/.test(value), 'INVALID_ARGUMENT', 'Invalid ' + name);
  return value;
}
export function amount(value, label, positive = false) {
  demand(typeof value === 'string' && /^(0|[1-9]\d*)(\.\d+)?$/.test(value) && value.length <= 40, 'INVALID_ARGUMENT', 'Expected an exact decimal string for ' + label);
  const result = Decimal.normalize(value);
  demand(!positive || Decimal.compare(result, '0') > 0, 'INVALID_ARGUMENT', label + ' must be positive');
  return result;
}
export function owner(host) {
  const current = host.context;
  const id = current?.kind === 'main' ? current.sessionId : current?.ownerSessionId;
  demand(typeof id === 'string' && id.length > 0, 'FORBIDDEN', 'A host-owned conversation is required');
  return id;
}
export const key = (...parts) => digest(parts).slice(7);
export const sum = values => values.reduce((prev, value) => Decimal.add(prev, value), '0');
export const min = (a,b) => Decimal.compare(a,b) <= 0 ? a : b;
export const max = (a,b) => Decimal.compare(a,b) >= 0 ? a : b;
export function netPosition(positions,symbol) {return sum(positions.filter(p=>p.symbol===symbol).map(p=>p.side==='sell'||p.side==='short'?Decimal.sub('0',p.quantity):p.quantity));}
export function time(value) { return typeof value === 'number' ? value : typeof value === 'string' ? Date.parse(value) : NaN; }
export function audit(repo, binding, type, value, now) {
  const sequence = (repo.get('meta', 'journal', true)?.seq ?? 0) + 1;
  repo.put('meta', {id:'journal',seq:sequence});
  repo.put('account_versions',{id:binding.accountKey,seq:sequence});
  return repo.put('audit', {id:String(sequence).padStart(16,'0'),seq:sequence,binding_id:binding.id,accountKey:binding.accountKey,type,available_at:now,...value});
}


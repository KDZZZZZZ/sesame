import { lookup } from 'node:dns/promises';
import { request } from 'node:https';
import { BlockList, isIP } from 'node:net';
import { Readable } from 'node:stream';
import { publicValue, requireThat } from './registry.js';

const blocked = new BlockList();
for (const [ip,prefix] of [['0.0.0.0',8],['10.0.0.0',8],['100.64.0.0',10],['127.0.0.0',8],['169.254.0.0',16],
  ['172.16.0.0',12],['192.0.0.0',24],['192.0.2.0',24],['192.31.196.0',24],['192.52.193.0',24],['192.88.99.0',24],
  ['192.168.0.0',16],['192.175.48.0',24],['198.18.0.0',15],['198.51.100.0',24],['203.0.113.0',24],['224.0.0.0',4],['240.0.0.0',4]]) {
  blocked.addSubnet(ip,prefix,'ipv4');
}
const ipv6Global = new BlockList();
ipv6Global.addSubnet('2000::',3,'ipv6');
for (const [ip,prefix] of [['2001::',23],['2001:db8::',32],['2002::',16],['3fff::',20]]) blocked.addSubnet(ip,prefix,'ipv6');

export function publicAddress(address) {
  const family=isIP(address);
  return family===4 ? !blocked.check(address,'ipv4') : family===6 && !address.includes('%') &&
    ipv6Global.check(address,'ipv6') && !blocked.check(address,'ipv6');
}

export function customRssUrl(input) {
  publicValue(input);
  const url=typeof input==='string' && input.length<=2048 ? URL.parse(input) : null;
  requireThat(url?.protocol==='https:' && !url.username && !url.password && !url.hash,'INVALID_INPUT','A custom RSS channel requires a public HTTPS URL without credentials or fragments.');
  const host=url.hostname.replace(/^\[|\]$/g,'').replace(/\.$/,'');
  const valid=isIP(host) ? publicAddress(host) : host.includes('.') && !/(?:^|\.)(?:localhost|local|internal|lan|home|test|invalid|onion|arpa)$/.test(host);
  requireThat(valid,'INVALID_INPUT','The custom feed must have a public Internet host.');
  return url;
}

// Resolve once per connection. TLS and Host use the original DNS name; the
// actual TCP connection uses only a validated address from this resolution.
export function publicRssFetch({resolve=lookup, send=request}={}) {
  return async (address,{headers,signal}={}) => {
    const url=customRssUrl(String(address));
    const host=url.hostname.replace(/^\[|\]$/g,'');
    const family=isIP(host);
    signal?.throwIfAborted();
    const answers=family ? [{address:host,family}] : await resolve(host,{all:true,verbatim:true});
    requireThat(answers.length && answers.every(a=>isIP(a.address)===a.family && publicAddress(a.address)),
      'PERMISSION_DENIED','The custom feed did not resolve exclusively to public addresses.');
    signal?.throwIfAborted();
    const pinned=answers[0];
    const safeHeaders={};
    for (const name of ['accept','if-none-match','if-modified-since']) if (headers?.has(name)) safeHeaders[name]=headers.get(name);
    return new Promise((done,fail)=>{
      const req=send(url,{method:'GET',agent:false,signal,headers:safeHeaders,rejectUnauthorized:true,autoSelectFamily:false,
        family:pinned.family,lookup(_host,options,cb){if(options.all) cb(null,[pinned]); else cb(null,pinned.address,pinned.family);}},response=>{
        if (response.statusCode>=300 && response.statusCode<400 && response.statusCode!==304) {
          response.destroy();
          fail(Object.assign(new Error('The publisher redirected this custom feed. Select the public final URL.'),{code:'PERMISSION_DENIED'}));
          return;
        }
        const outputHeaders=new Headers();
        for (const name of ['content-length','content-type','etag','last-modified','retry-after']) {
          if (typeof response.headers[name]==='string') outputHeaders.set(name,response.headers[name]);
        }
        const body=[204,205,304].includes(response.statusCode) ? null : Readable.toWeb(response);
        if (!body) response.resume();
        done(new Response(body,{status:response.statusCode,headers:outputHeaders}));
      });
      req.once('error',fail);
      req.end();
    });
  };
}

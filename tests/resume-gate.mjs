import fs from 'node:fs';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {load} from './common.mjs';
const {page}=load();
const src=fs.readFileSync(new URL('../src/host-rng.js',import.meta.url),'utf8');
const gate=page.slice(page.indexOf('async function waitForReseed'),page.indexOf('let reseedNotice'));
const ctx=vm.createContext({performance, sleep:n=>new Promise(r=>setTimeout(r,n))});
vm.runInContext(src+'\n'+gate,ctx);
assert(page.indexOf('await Promise.race([waitForReseed(') > 0);
assert(page.indexOf('await Promise.race([waitForReseed(')<page.indexOf('greet(6000)'));
const make=()=>new Int32Array(new SharedArrayBuffer(36));
for (const [cpu, count, errors] of [[0,0,0],[1,24,0],[1,32,1],[0,48,0]]) {
  const stats=make(), irq=ctx.generationIRQ(stats,cpu);
  irq(1);
  stats[cpu*4+2]=count;
  stats[cpu*4+3]=errors;
  stats[(1-cpu)*4+2]=32;
  irq(0);
  await assert.rejects(ctx.waitForReseed(stats,()=>true,100),/unavailable/);
}
for(const cpu of [0,1]) {
  const stats=make(), irq=ctx.generationIRQ(stats,cpu);
  irq(0);
  assert.equal(stats[8],0);
  irq(1);
  stats[cpu*4+2]+=32;
  await assert.rejects(ctx.waitForReseed(stats,()=>true,20),/refusing/);
  irq(0);
  await assert.rejects(ctx.waitForReseed(stats,()=>false,20),/refusing/);
  await ctx.waitForReseed(stats,()=>true,100);
}
console.log('OK: VMGenID interrupt completion, same-core reads, failed source, timeout, kernel notice');

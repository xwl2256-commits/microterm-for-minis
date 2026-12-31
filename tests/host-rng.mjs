import fs from 'node:fs';
import vm from 'node:vm';
import assert from 'node:assert/strict';
import {join} from 'node:path';
const helper=fs.readFileSync(new URL('../src/host-rng.js',import.meta.url),'utf8');
const memory=new WebAssembly.Memory({initial:2,maximum:2,shared:true});
const calls=new Int32Array(new SharedArrayBuffer(32));
for(const [cpu,name] of ['microterm-worker.js','microterm-cpu-worker.js'].entries()){
  assert(fs.readFileSync(join(process.argv[2] || '.', 'files', name), 'utf8').startsWith(helper));
  const stub={getRandomValues(v){assert(v.length<=65536);v.fill(23);return v;}};
  const api={}; const g=vm.createContext({crypto:stub});
  vm.runInContext(helper,g);g.installHostRandom(api,()=>memory,calls,cpu);
  assert.equal(api.random_get(0,65540),0);
  assert.equal(new Uint8Array(memory.buffer)[65539],23);
  stub.getRandomValues=()=>{throw Error('unavailable');};
  assert.equal(api.random_get(0,24),29);
  assert.deepEqual([...calls.slice(cpu*4,cpu*4+4)],[1,2,65540,1]);
}
console.log('WASI shared-memory fill and unavailable-host checks passed.');

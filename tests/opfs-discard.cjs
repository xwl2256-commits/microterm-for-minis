// Run with Node 24+: node tests/opfs-discard.cjs dist
'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const E = 8 << 20, K = 4096, HIGH = 513;
const files = path.join(process.argv[2], 'files');
const source = name => fs.readFileSync(path.join(files, name), 'utf8');

function disk() {
  const entries = new Map(), events = [], faults = {};
  const put = (name, bytes) => entries.set(name, {data:Buffer.from(bytes), handles:0});
  const dir = {
    async getFileHandle(name, opts) {
      if (!entries.has(name)) {
        if (!opts?.create) throw new Error('missing file: '+name);
        put(name, []);
      }
      const e = entries.get(name);
      const grow = n => {
        if (n <= e.data.length) return;
        const data = Buffer.alloc(n); e.data.copy(data); e.data = data;
      };
      return {async createSyncAccessHandle() {
        e.handles++;
        let closed = false;
        const check = () => assert(!closed);
        return {
          getSize() {check(); return e.data.length;},
          read(buf, {at}) {check(); return e.data.copy(buf, 0, at, Math.min(e.data.length, at+buf.length));},
          write(buf, {at}) {check(); grow(at+buf.length); e.data.set(buf, at); return buf.length;},
          truncate(n) {
            check(); events.push(['truncate', name, n]);
            grow(n); e.data = e.data.subarray(0,n);
          },
          flush() {
            check(); events.push(['flush', name]);
            if (name==='meta.json' && faults.meta) throw Error('metadata flush failure');
          },
          close() {check(); closed=true; e.handles--;},
        };
      }};
    },
    async removeEntry(name) {
      assert(entries.has(name)); assert.equal(entries.get(name).handles,0);
      events.push(['remove',name]);
      if (faults.remove===name) throw Error('delete failure');
      entries.delete(name);
    },
  };
  return {dir, entries, events, faults, put};
}

async function main() {
  const m = disk();
  m.put('e0', Buffer.alloc(E, 0xa7));
  m.put('e1', Buffer.alloc(E, 0x13));
  m.put('e2', Buffer.alloc(3*K, 0x56));
  m.put('e'+HIGH, Buffer.alloc(2*K, 0x8e));
  const s = { TextEncoder, postMessage: e => m.events.push(['event', e]),
    setTimeout: () => 1, BroadcastChannel: class {} };
  s.self=s;
  vm.createContext(s);
  vm.runInContext(source('opfs-disk-worker.js')+`
    globalThis.setup=(dir,ids)=>{
      diskDir=dir; diskSizeBytes=64*1024**3; diskSeeded=true;
      ctrl=new Int32Array(new SharedArrayBuffer(64));
      payload=new Uint8Array(new SharedArrayBuffer(16384));
      for (const id of ids) existingExtents.add(id);
      return {ctrl,payload};
    };
    globalThis.c={handlePendingOp, doWrite, doRead};
  `, s);
  const {ctrl,payload}=s.setup(m.dir,[0,1,2,HIGH]);
  async function request(off,len,op=5) {
    ctrl.set([1,op,off>>>0,Math.floor(off/2**32),len],0);
    await s.c.handlePendingOp();
    return [ctrl[0],ctrl[5]>>>0,ctrl[6]>>>0];
  }
  assert.deepEqual(await request(K,K),[2,0,0]); // interior
  assert.deepEqual(await request(E-K,2*K),[2,K,1]); // e0 suffix, e1 prefix untouched
  assert.equal(m.entries.get('e0').data.length,E-K);
  assert.equal(m.entries.get('e1').data[0],0x13);
  assert(m.events.findIndex(x=>x[0]==='flush' && x[1]==='meta.json') <
    m.events.findIndex(x=>x[0]==='truncate' && x[1]==='e0'));
  assert.deepEqual(await request(E,E+3*K),[2,E+3*K,2]); // e1 and short e2 wholly covered
  assert(!m.entries.has('e1') && !m.entries.has('e2'));
  assert.deepEqual(await request(E,E+3*K),[2,0,2]); // idempotent, no creation
  assert.deepEqual(await request(E,0),[3,0,2]);
  assert.deepEqual(await request(E+1,K),[3,0,2]);
  assert.deepEqual(await request(64*1024**3,K),[3,0,2]);
  assert.deepEqual(await request(E,K,99),[3,0,2]);
  assert.deepEqual(await request(E,K,1),[2,K,2]);
  assert(payload.subarray(0,K).every(v=>v===0));
  assert.deepEqual(await request(E-2*K,2*K,1),[2,2*K,2]);
  assert(payload.subarray(0,K).every(v=>v===0xa7) && payload.subarray(K,2*K).every(v=>v===0));
  payload.fill(0x44,0,K);
  assert.deepEqual(await request(E,K,2),[2,K,3]);
  assert(m.entries.get('e1').data.every(v=>v===0x44));
  m.faults.meta=true;
  assert.deepEqual(await request(E,K),[3,0,4]);
  assert.equal(m.entries.get('e1').data.length,K);
  m.faults.meta=false;
  m.faults.remove='e1';
  assert.deepEqual(await request(E,K),[3,0,5]);
  assert.equal(m.entries.get('e1').data.length,K);
  m.faults.remove=null;
  assert.deepEqual(await request(E,K),[2,K,6]);
  assert.deepEqual(await request(HIGH*E,2*K),[2,2*K,7]);
  assert(!m.entries.has('e'+HIGH));
  assert.equal(JSON.parse(m.entries.get('meta.json').data).writeGen,7);

  // Execute the actual JS import handler with real disk classes but no guest VM.
  const host=vm.createContext({Fd:class {}, Uint8Array});
  const w=source('microterm-worker.js');
  const pick=(begin,end)=>{const i=w.indexOf(begin),j=w.indexOf(end,i+1);assert(i>=0&&j>i);return w.slice(i,j);};
  vm.runInContext(pick('function discardDiskRange','\nlet opfsSnapBinHandle')+'\n'+
    pick('const DISK_OP_READ','\nclass OpenOpfsSparseDiskFile')+'\n'+
    pick('class OpenOpfsSparseDiskFile','\nconst KEEP_MS')+`
    globalThis.make=()=>new OpfsSparseDiskInode(null,null,null,64*1024**3);
    globalThis.open=inode=>new OpenOpfsSparseDiskFile(inode);
    globalThis.discard=discardDiskRange;
  `,host);
  const inode=host.make(); const fds=[{},host.open(inode),host.open(host.make())]; const calls=[];
  inode.rpc=(...args)=>{calls.push(args);return {ok:true};};
  assert.equal(host.discard({fds},inode,0,0n,4096n),-1); // non-disk descriptor
  assert.equal(host.discard({fds},inode,2,0n,4096n),-1); // other disk
  assert.equal(host.discard({fds},inode,1,-1n,4096n),-1);
  assert.equal(host.discard({fds},inode,1,64n*1024n**3n,4096n),-1);
  assert.equal(host.discard({fds},inode,1,4n*1024n**3n,1n<<31n),0);
  assert.deepEqual(calls,[[5,4n*1024n**3n,1<<30<<1>>>0]]);
  console.log('PASS: descriptor/range checks, full and suffix DISCARD, ordering, no-op, recreation, bounds >4 GiB and injected failures');
}
main().catch(error => { console.error(error); process.exitCode=1; });

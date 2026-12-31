// Unofficial Minis adaptation of MicroTerm and TinyARM by xlab (Apache-2.0); not an official release of either project. See licenses/NOTICE.md.
// A computer with no server: Alpine Linux (arm64) in an emulator (TinyARM and
// the workers of MicroTerm, Apache-2.0) inside this computer's browser page
// on the phone. The system is Alpine's own root file system, downloaded from
// Alpine (or from the address the user gives) at the first start; its packages
// come from the same place. The emulator, the kernel and the small program
// that runs the commands are in the folder files/ beside this file.
//
// - Commands run at the same time, each with its own stdout and stderr, and
//   stopping one ends everything it started.
// - The disk is in the browser's storage for this computer, so what is
//   installed stays. When the browser is closed for being idle the running
//   machine is saved as well, and the next command goes on from there.
// - The machine's kernel mounts the phone's folders itself, over 9P: the page
//   hands the messages to the app (minis.files). Network disks, and everything
//   with an older app or older emulator files, come over WebDAV instead.
// - The phone's commands and network, and WebDAV, come through host.phone.connect:
//   the machine has no network card, its connections, datagrams and pings
//   are made by the phone.

const PAGE = __EMBEDDED_PAGE__;
const ENTRY = 'http://127.0.0.1:7080';
const ALPINE = 'https://dl-cdn.alpinelinux.org/alpine/v3.25/releases/aarch64/alpine-minirootfs-3.25.1-aarch64.tar.gz';
// The disk's largest size; it takes what is written. The number of files grows
// with it. 64 GB is the most its file system can grow to. An older, smaller disk is
// enlarged at the next cold start and can never be made smaller again.
const DISK_MB = 65536;
const KEPT = { signal: null }; // the page's, not a command's
// What the emulator's cores load as their JIT host: the real one, which then says
// less about this browser than it found. `without`: 4 is tail calls, 64 an iPhone,
// with 256 selecting a shared slot budget on older runtimes.
// `late`: in iOS 26.2 a core cannot copy to or fill memory that another thread added
// after the core was made (WebKit bug 303387; which release has the correction is not
// said, so 26.3 counts too). There a core is made only when it starts to run: the
// machine has its memory by then.
const jitHost = (without, instead, late) => `importScripts('tinyarm-jit-host.js');
{ const p = TinyArmJitHost.prototype, caps = p.caps; p.caps = function () { const c = caps.call(this); return c & ~${without} | (c & 64 ? ${instead} : 0); }; }` + (late ? `
if (/cpu-worker/.test(self.location)) {
  const p = TinyArmJitHost.prototype, bind = p.bind;
  p.bind = function (instance) { instance.host = this; };
  WebAssembly.instantiate = async (module, imports) => ({ get exports() {
    const made = new WebAssembly.Instance(module, imports);
    Object.defineProperty(this, 'exports', { value: made.exports });
    bind.call(this.host, made);
    return made.exports;
  } });
}` : '');

class MicroTermForMinis extends ComputerProvider {
  static id = 'io.github.xwl2256-commits.microterm-for-minis';
  static name = 'MicroTerm for Minis (unofficial)';
  static version = '1.0.5';
  static api = 1;
  static description = 'Alpine Linux in an emulator on this iPhone. The first start downloads about 14 MB plus Alpine, the first command some tools.';
  static browser = true;
  static prestart = true;   // the default: started when a chat on it opens
  static icon = 'emulator';
  static system = {
    platform: 'linux', arch: 'arm64', shell: '/bin/bash', home: '/root', packageManager: 'apk',
    notes: 'It is an emulated computer with 0.5 to 1 GB of memory (see `free -m`): slower than a real one, so prefer `apk add` over compiling. It starts as a small Alpine with bash and curl; add python3, git and the like with `apk add`. '
      + 'Installed packages and files stay. TCP, UDP and ping (also traceroute) go out through the phone and only while a command is running; there is no QUIC (HTTP/3), no multicast, and nothing can connect to it from outside. '
      + 'It is paused some minutes after the last command, with everything that runs in the background.'
  };
  static fields = [
    { key: 'system', type: 'text', label: 'Alpine System', required: true, default: ALPINE, help: 'A root file system for arm64 (.tar.gz) from Alpine or a mirror. Used once, for a new computer; its packages come from the same place.' },
    { key: 'source', type: 'text', label: 'Emulator Files', required: true, default: 'https://raw.githubusercontent.com/xwl2256-commits/microterm-for-minis/main', help: 'The address of the folder with files.json. Needed for the first start only.' },
    { key: 'cores', type: 'number', label: 'CPU Cores', default: 4 },
    { key: 'memory', type: 'number', label: 'Memory (GB)', placeholder: 'Automatic', help: 'From 0.5 to 1. Empty: 1, or 0.5 on an iPhone with 4 GB of memory. Before iOS 26 it is always 0.5. The emulator needs some more on top. With too much for this phone, iOS ends the computer when it fills its memory.' },
    { key: 'jit', type: 'toggle', label: 'JIT Compilation', default: true, help: 'Programs run several times as fast with it. Leave it on: if iOS ends this computer while it starts, it goes on with less of it by itself.' }
  ];
  static capabilities = {
    phoneFiles: true, phoneCommands: true, phoneNetwork: 'proxy', stop: true, persistentDisk: true,
    background: { reason: 'the machine is paused some minutes after the last command' }
  };
  // Eight downloads at once through the emulated network time out; four work.
  static mcp = {
    stdio: true, http: true, sse: true, libc: 'musl',
    runtimes: { python3: 'install', uvx: 'install', npx: 'install' },
    install: true, daemon: { maxSeconds: 120 },
    limits: { servers: 2, memoryMB: 900, downloads: 4 },
    notes: 'The first use of a server takes about a minute. Packages without musl wheels cannot be installed.'
  };

  // Where the emulator's files are. GitHub refuses a network for a while when many
  // people share it (429), and some networks reach only one of the two: a folder in
  // a GitHub repository is also at jsDelivr, and the other way round.
  places(source) {
    const base = source.trim().replace(/\/+$/, '');
    const at = /^https:\/\/raw\.githubusercontent\.com\/([^/]+\/[^/]+)\/(?:refs\/(?:heads|tags)\/)?([^/]+)(\/.*)?$/.exec(base)
      || /^https:\/\/[a-z]+\.jsdelivr\.net\/gh\/([^/]+\/[^/@]+)@([^/]+)(\/.*)?$/.exec(base);
    if (!at) return [base];
    const [, repository, ref, path = ''] = at;
    return [...new Set([base, `https://raw.githubusercontent.com/${repository}/${ref}${path}`,
      `https://cdn.jsdelivr.net/gh/${repository}@${ref}${path}`, `https://fastly.jsdelivr.net/gh/${repository}@${ref}${path}`])];
  }

  // Their list: asked for once, again by a test of the computer, and after an update
  // of this file, which may come with other ones. Without an answer: those it has.
  listing(config, kept, fresh) {
    const places = this.places(config.source), known = kept && places.includes(kept.base) && !fresh;
    if (known && kept.by === this.constructor.version) return kept;
    // For commands that start together, and no more than once while there is no answer.
    if (!known || !this.asked) this.asked = this.ask(places, known ? 5000 : places.length > 1 ? 15000 : 60000).catch(e => { if (kept) return kept; throw e; });
    return this.asked;
  }

  async ask(places, ms) { // an older app's host.fetch has no time limit
    const why = [];
    for (const base of places) {
      const r = await Promise.race([host.fetch(base + '/files.json', { timeout: ms }), host.sleep(ms).then(() => ({ status: 'nothing' }))]).catch(e => ({ status: e.message }));
      if (r.ok && r.json && r.json.files) return Object.assign({ base, by: this.constructor.version }, r.json);
      why.push(base + '/files.json answered ' + (r.ok ? 'something else' : r.status));
    }
    throw new Error('the emulator files cannot be reached: ' + why.join('; '));
  }

  // The root file system and its packages' addresses. Alpine and its mirrors
  // have the checksum beside each file.
  async system(config) {
    const url = String(config.system || ALPINE).trim();
    if (!/^https?:\/\//.test(url)) throw new Error('Alpine System is not a web address: ' + url);
    const at = /^(.*\/(?:v\d+\.\d+|edge))\/releases\/[^/]+\/[^/]+$/.exec(url);
    const repositories = at ? [at[1] + '/main', at[1] + '/community'] : [];
    const file = { url, keep: false };
    if (host.store.get('installed')) return { file, repositories }; // not downloaded again
    const r = await host.fetch(url + '.sha256').catch(() => null);
    const sum = r && r.ok && /^\s*([0-9a-f]{64})\b/i.exec(r.text);
    if (sum) file.sha256 = sum[1].toLowerCase();
    // Only a new disk needs it, so this is no error yet.
    else if (url === ALPINE) return { file, repositories, problem: 'Alpine cannot be reached: ' + (r ? 'its checksum answered ' + r.status : 'no answer') };
    else console.warn('no checksum beside', url);
    return { file, repositories };
  }

  // How programs are compiled: 0 with everything, 1 without tail calls, 2 not at
  // all. iOS 27.0 to 27.2 ends the page at the first tail call from one compiled
  // block into another (WebKit bug 325447; right again in 27.3). A start that ended
  // the page makes those of the next week go a step down, unless this file, iOS or a
  // setting of the computer is another by then.
  jit(config) {
    const os = String(host.app && host.app.osVersion || '');
    const at = [this.constructor.version, os, config.cores, config.memory].join(' '), kept = host.store.get('jit');
    const step = config.jit === false ? 2 : /^27\.[0-2](\.|$)/.test(os) ? 1 : 0;
    if (kept && kept.at === at && Date.now() - kept.since < 7 * 86400000 && config.jit !== false) return { at, step: Math.max(kept.step, step), told: kept.told };
    if (kept) host.store.delete('jit');
    return { at, step };
  }

  // The page ended with `jit`. Another command that saw it too may have said so already.
  lower(jit, config) {
    if (jit.step < 2 && this.jit(config).step === jit.step) host.store.set('jit', { at: jit.at, step: jit.step + 1, since: Date.now() });
  }

  async machine(config, signal, fresh) {
    if (!host.phone) throw new Error('this version of the app is too old for this file');
    const kept = host.store.get('files'), list = await this.listing(config, kept, fresh);
    const system = await this.system(config);
    // Before the first start with them the page brings the files here, each from the
    // first place that gives it: the app keeps them by their checksums, whatever the
    // address. The machine's own image is needed only for a new disk.
    const names = Object.keys(list.files), image = name => name.startsWith('rootfs-');
    const version = names.map(name => list.files[name].sha256.slice(0, 8)).join('');
    // A list from before an update of this file is of files that this phone has, and
    // perhaps of one that was never used and so is not here.
    const bring = list.by !== this.constructor.version || host.store.get('brought') === version ? [] : names.filter(name => !image(name) || !host.store.get('installed'));
    const places = bring.length ? [list.base, ...this.places(config.source).filter(p => p !== list.base)] : [list.base];
    const cores = Math.min(Math.max(Math.trunc(config.cores || 4), 1), 8);
    // iOS ends the page when it takes too much: above 2 GB since iOS 26, above 1.5 GB
    // before. The machine's memory counts in full once it was used, or saved, and the
    // emulator and the compiled programs take 0.6 to 0.7 GB more, so before iOS 26 there
    // is room for 0.5 GB only. Older apps do not say how much the phone has.
    const app = host.app || {}, older = app.platform !== 'macos' && parseInt(app.osVersion) < 26;
    const set = +config.memory || (app.memoryMB < 5000 ? 0.5 : 1);
    const memoryMB = older ? 512 : Math.round(Math.min(Math.max(set, 0.5), 1) * 1024);
    let page, how;
    for (let left = 5; !how; left--) {
      const jit = this.jit(config), files = {}, os = String(host.app && host.app.osVersion || ''), failed = this.failed;
      const own = jitHost(jit.step ? 4 | 64 : 64, 256, /^26\.[23](\.|$)/.test(os));
      if (!system.problem) files['system.tar.gz'] = system.file;
      const as = name => name === 'tinyarm-jit.js' ? 'tinyarm-jit-host.js' : name;
      for (const name of names) {
        if (jit.step && name.startsWith('jit-lib')) continue; // it is made of tail calls
        places.forEach((base, i) => {
          files[(i ? 'place' + i + '/' : '') + as(name)] = { url: base + '/files/' + name, sha256: list.files[name].sha256, keep: !image(name) || bring.includes(name) };
        });
      }
      files['tinyarm-jit.js'] = own;
      // The app removes every file that the page does not name: those it had are named
      // until the new ones have started, for the way back.
      if (kept) for (const name of Object.keys(kept.files)) {
        const sha256 = kept.files[name].sha256;
        if (!image(name) && !(list.files[name] && list.files[name].sha256 === sha256)) files['before/' + name] = { url: kept.base + '/files/' + name, sha256, keep: true };
      }
      page = await host.browser.open({ html: PAGE, files, idleSeconds: 300, phoneFiles: true });
      let resumed = false, ready;
      if (!page.reused) this.servePhone(page).catch(e => {
        console.warn('phone connections:', e.message);
        // Ended by iOS right after the start, when the programs have only begun. Not when
        // the app has closed it, as it does when the phone is short of memory.
        if (!resumed && Date.now() - ready < 10000 && !e.message.includes('the browser was closed')) this.lower(jit, config);
      });
      try {
        if (!page.reused) this.page = null;
        if (!this.page) resumed = await page.evaluate('resumes', null, { signal });
        how = await page.evaluate('start(arg)', { manifest: list.manifest, cores, memoryMB, diskMB: DISK_MB, repositories: system.repositories, noSystem: system.problem,
          bring: bring.map(as).filter(name => files[name]), places: places.length, jit: jit.step < 2, os: os && 'iOS ' + os }, { timeout: 290000, signal });
        ready = Date.now();
      } catch (e) {
        if (signal && signal.aborted) throw e;
        // Not by the error's words: they are another with each app and language. An older app says a little later that the page is gone.
        await host.sleep(500);
        const alive = await page.alive();
        if (alive || this.failed !== failed) { // or another command that waited for this start has closed it
          this.failed = {};
          if (alive) {
            host.store.delete('brought'); // perhaps iOS has removed some of them
            await page.close().catch(() => {});
            this.failed = {};
          }
          if (String(e.message).includes('VMGenID:')) throw e;
          // Other files than before, after an update: with those it had, then.
          if (!kept || fresh || list.by === kept.by || !this.places(config.source).includes(kept.base)) throw e;
          console.warn('the new emulator files did not start:', e.message);
          this.asked = Promise.resolve(kept);
          return this.machine(config, signal);
        }
        // iOS ended it. A saved machine is not brought back a second time (the page
        // sees to that); a new one is started with less.
        console.warn('the page ended while the machine started: ' + (resumed ? 'saved machine' : 'JIT step ' + jit.step));
        if (!left || !resumed && jit.step === 2) throw new Error('The page this computer runs in ended while it started. Lower Memory (GB) or CPU Cores in its settings.');
        if (!resumed) this.lower(jit, config);
      }
    }
    this.page = page;
    this.agent = how.version || 1;
    // For a machine that runs already they are for its next start.
    if (list !== kept && (fresh || !page.reused)) host.store.set('files', list);
    if (bring.length && !page.reused) host.store.set('brought', version);
    if (!page.reused) console.log('machine ready', JSON.stringify(how), 'JIT step', this.jit(config).step);
    if (how.system) host.store.set('installed', system.file.url);
    if (how.safeMode) console.warn('the disk could not be used: nothing written now will stay');
    return page;
  }

  // Starts the machine, or finds it running.
  connect(ctx, fresh) { return this.machine(ctx.config, ctx.signal, fresh); }

  // The machine's connections to the phone's entry, for as long as the page lives.
  async servePhone(page) {
    for await (const id of await page.messages('phone', KEPT)) {
      this.join(page, id).catch(e => page.evaluate('fromPhone(arg)', { s: id, close: true }, KEPT).catch(() => {}));
    }
  }

  async join(page, id) {
    const [out, conn] = await Promise.all([page.messages('p' + id, KEPT), host.phone.connect()]);
    const down = (async () => {
      for await (const d of conn) if (!await page.evaluate('fromPhone(arg)', { s: id, d }, { timeout: 86400000, signal: null })) return;
      await page.evaluate('fromPhone(arg)', { s: id, end: true }, KEPT);
    })();
    // Never left half open: whoever waits for the rest would wait forever.
    down.catch(e => { console.warn('phone connection:', e.message); page.evaluate('fromPhone(arg)', { s: id, close: true }, KEPT).catch(() => {}); conn.close(); });
    try {
      for await (const m of out) {
        if (m.d) await conn.write(m.d);
        else if (m.end) await conn.end();
        else break;
      }
    } finally { await conn.close(); }
  }

  // What a command or a terminal gets, for the program in the machine.
  request(req, ctx) {
    const phone = ctx.phone, env = Object.assign({}, req.env, phone.env(ENTRY));
    const request = {
      env, chat: req.session,
      filesToken: phone.files.allowed ? phone.files.token : '', readOnly: phone.files.allowed ? phone.files.readOnly : [],
      webdavOnly: phone.files.allowed ? phone.files.webdavOnly || [] : [],
      commands: phone.commands.allowed ? phone.commands.names : [],
      networkToken: phone.network.allowed ? new URL(env.MINIS_PHONE_PROXY).password : ''
    };
    delete env.MINIS_PHONE_PROXY; // every connection goes that way by itself
    return request;
  }

  async *exec(req, ctx) {
    const page = await this.connect(ctx);
    if (ctx.signal.aborted) return;
    const jit = this.jit(ctx.config);
    if (ctx.config.jit !== false && jit.step === 2 && !jit.told) {
      host.store.set('jit', Object.assign(host.store.get('jit'), { told: true }));
      yield { stderr: '[This computer now runs without JIT compilation, several times as slow: the page it runs in had ended while it started. JIT is tried again in a week, or as soon as JIT Compilation has been switched off and on in the computer\'s settings.]\n' };
    }
    const request = Object.assign(this.request(req, ctx), { command: req.command });
    const id = host.uuid(), output = await page.messages(id);
    ctx.signal.addEventListener('abort', () => { page.evaluate('stop(arg)', id, KEPT).catch(() => {}); output.return(); });
    await page.evaluate('run(arg)', { id, request });
    for await (const m of output) {
      if (m.o !== undefined) yield { stdout: m.o, base64: true };
      else if (m.e !== undefined) yield { stderr: m.e, base64: true };
      else if (m.failed !== undefined) throw new Error(m.failed);
      else { yield { exit: m.x }; return; }
    }
  }

  // The computer's screen: bash on a terminal, until it is closed.
  async terminal(req, ctx) {
    const page = await this.connect(ctx);
    if (this.agent < 2) throw new Error('the emulator files are of an older version, without a terminal');
    const id = host.uuid(), output = await page.messages(id, { signal: ctx.signal });
    const request = Object.assign(this.request(req, ctx), { terminal: true, cols: req.cols, rows: req.rows });
    await page.evaluate('run(arg)', { id, request }, KEPT);
    return {
      async *[Symbol.asyncIterator]() {
        for await (const m of output) {
          if (m.o !== undefined || m.e !== undefined) yield { stdout: m.o !== undefined ? m.o : m.e, base64: true };
          else if (m.failed !== undefined) throw new Error(m.failed);
          else { yield { exit: m.x }; return; }
        }
      },
      write: d => page.evaluate('input(arg)', { id, d }, { timeout: 86400000, signal: null }),
      resize: (cols, rows) => page.evaluate('resize(arg)', { id, cols, rows }, KEPT),
      close: () => page.evaluate('stop(arg)', id, KEPT)
    };
  }

  // Every few seconds while the app shows a running command.
  async stats(ctx) {
    if (!this.page || !await this.page.alive()) return null;
    return this.page.evaluate('stats()', null, { timeout: 3000, signal: ctx.signal });
  }

  async describe(ctx) {
    const page = await this.connect(ctx, true);
    const id = host.uuid(), output = await page.messages(id);
    await page.evaluate('run(arg)', { id, request: { plain: true, command: '. /etc/os-release; echo "$PRETTY_NAME"; echo "$VERSION_ID"', env: {}, chat: 'setup' } });
    let text = '';
    for await (const m of output) {
      if (m.o !== undefined) text += host.base64.decode(m.o);
      else if (m.failed !== undefined) throw new Error(m.failed);
      else if (m.x !== undefined) break;
    }
    const [os, version] = text.split('\n');
    return { os, version };
  }
}
registerComputerProvider(MicroTermForMinis);

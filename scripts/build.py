#!/usr/bin/env python3
"""Build and verify a Minis provider without modifying any installed or tracked files."""
import argparse
import gzip
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tempfile

ROOT = Path(__file__).resolve().parents[1]
SOURCE = ROOT / 'src'
LOCK = json.loads((ROOT / 'upstream.lock').read_bytes())
BUILD = ROOT / '.build'
DIST = ROOT / 'dist'


def run(*cmd, cwd=ROOT, **kwargs):
    return subprocess.run(cmd, cwd=cwd, check=True, **kwargs)


def require(ok, message):
    if not ok:
        raise SystemExit(str(message))


def sha(data):
    return hashlib.sha256(data).hexdigest()


def bundle():
    page = (SOURCE / 'page.html').read_text(encoding='utf-8')
    template = (SOURCE / 'provider.template.js').read_text(encoding='utf-8')
    marker = '__EMBEDDED_PAGE__'
    require(template.count(marker) == 1, 'Expected one page marker')
    quoted = json.dumps(page, ensure_ascii=False).replace('\u2028', r'\u2028').replace('\u2029', r'\u2029')
    output = template.replace(marker, quoted).encode()
    require(len(output) <= 256 * 1024, 'Provider exceeds 256 KiB')
    run('node', '--check', input=output)
    for script in re.findall(r'<script>(.*?)</script>', page, re.S):
        run('node', '--check', input=script.encode())
    return output


def upstream(name, dst):
    """Check out only the locked revision, never a moving default branch."""
    spec = LOCK[name]
    rev = spec['commit']
    require(re.fullmatch('[0-9a-f]{40}', rev), 'Invalid pin')
    repo = BUILD / (name + '.git')
    if not repo.exists():
        run('git', 'init', '--quiet', '--bare', repo)
    if subprocess.run(['git', 'cat-file', '-e', rev+'^{commit}'], cwd=repo, stderr=subprocess.DEVNULL).returncode:
        mirror = os.environ.get(name.upper() + '_DIR', spec['url'])
        run('git', 'fetch', '--no-tags', '--depth=1', mirror, rev, cwd=repo)
    dst.mkdir()
    with tempfile.TemporaryFile() as archive:
        # With git-lfs installed: not the 60 MB of specifications that no build needs.
        run('git', 'archive', '--format=tar', rev, cwd=repo, stdout=archive, env=dict(os.environ, GIT_LFS_SKIP_SMUDGE='1'))
        archive.seek(0)
        run('tar', '-xf', '-', cwd=dst, stdin=archive)
    return dst


def apply(directory, patch):
    # Work in a disposable export, never the developer's own checkout.
    run('git', 'init', '--quiet', cwd=directory)
    run('git', 'apply', '--whitespace=nowarn', ROOT/'patches'/patch, cwd=directory)


def build_agent():
    env = dict(os.environ, CGO_ENABLED='0', GOOS='linux', GOARCH='arm64', GOARM64='v8.0', GOWORK='off')
    run('go', 'build', '-mod=readonly', '-trimpath', '-buildvcs=false', '-ldflags=-s -w',
        '-o', BUILD/'minis-agent', '.', cwd=SOURCE/'agent', env=env)
    print('Agent:', sha((BUILD/'minis-agent').read_bytes()))


def emulator(work, dest):
    revision = run('zig', 'version', stdout=subprocess.PIPE).stdout.decode().strip()
    require(revision == '0.17.0', f'Expected Zig 0.17.0, got {revision}')
    arm = upstream('tinyarm', work/'tinyarm')
    web = upstream('microterm', work/'microterm')
    apply(arm, 'emulator.patch')
    apply(arm, 's16.patch')
    apply(arm, 'balloon.patch')
    apply(arm, 'smccc.patch')
    apply(arm, 'vmgenid.patch')
    apply(arm, 'boot-seeds.patch')
    apply(arm, 'opfs-discard-wasi.patch')
    shutil.copyfile(SOURCE/'boot_seeds.zig', arm/'src/tinyarm/boot_seeds.zig')
    shutil.copyfile(SOURCE/'vmgenid.zig', arm/'src/tinyarm/vmgenid.zig')
    shutil.copyfile(SOURCE/'smccc_trng.zig', arm/'src/tinyarm/smccc_trng.zig')
    if os.environ.get('DIRECT_ZIG') == '1':
        run('sh', ROOT/'scripts/zig-direct.sh', cwd=arm)
    else:
        run('zig', 'build', 'web', '-Dwasm-jit=true', cwd=arm)
    wasm = arm/'zig-out/web/tinyarm.wasm'
    tag = sha(wasm.read_bytes())[:16]
    shutil.copyfile(wasm, dest/'tinyarm.wasm')
    for name, tree in [('tinyarm', arm), ('microterm', web)]:
        apply(tree, name+'-web.patch')
        if name == 'tinyarm':
            apply(tree, 's16-web.patch')
        if name == 'microterm':
            apply(tree, 'poll.patch')
            apply(tree, 'clock.patch')
            apply(tree, 'host-rng.patch')
            apply(tree, 'vmgenid-web.patch')
            apply(tree, 'opfs-discard-web.patch')
        else:
            apply(tree, 'jit-clock.patch')
        for path in LOCK[name]['files']:
            data = (tree/LOCK[name]['web']/path).read_bytes()
            if path in ('microterm-worker.js', 'microterm-cpu-worker.js'):
                data = (SOURCE/'host-rng.js').read_bytes() + data
            if path == 'microterm-worker.js':
                require(data.count(b'__WASM_TAG__') == 1, 'Worker must reference this Wasm build')
                data = data.replace(b'__WASM_TAG__', tag.encode())
            (dest/path).parent.mkdir(parents=True, exist_ok=True)
            (dest/path).write_bytes(data)
    for helper in ('microterm-clock.js', 'microterm-poll.js'):
        shutil.copyfile(SOURCE/helper, dest/helper)
    print('Built TinyARM, MicroTerm workers and WASI shim:', tag)


def image_files(m):
    return [m['kernel'], *m['rootfs']['chunks']]


def prepare_image(arm, web):
    # Modified from the pinned TinyARM and MicroTerm packaging scripts. See NOTICE.
    def edit(path, old, new):
        text = path.read_text()
        require(text.count(old) == 1, f'Unexpected upstream input: {path}')
        path.write_text(text.replace(old, new))
    conf = arm / 'layers-converter/assets/config/tinyarm/linux_arm64_config'
    shutil.copyfile(ROOT/'sources/linux_arm64_config', conf)
    for patch in sorted((ROOT/'sources/patches').glob('*.patch')):
        shutil.copyfile(patch, arm/'layers-converter/assets/patches/linux'/patch.name)
    init = web/'scripts/init-overlay/datadisk.go'
    edit(init, 'exec.Command("/bin/sh", "-c", "test -x /sbin/init && test -x /usr/local/bin/microterm-ctl")',
         'exec.Command("/usr/local/bin/minis-agent", "--check")')
    edit(init, '"-i", "65536"', '"-i", "52428"')
    edit(web/'scripts/build-ext4-template.sh', '-b 4096 -i 65536 -m 1', '-b 4096 -N 2560 -m 1')


def new_image(work, dest):
    arm = upstream('tinyarm', work/'image-arm')
    web = upstream('microterm', work/'image-web')
    prepare_image(arm, web)
    context = work/'image'
    context.mkdir()
    shutil.copyfile(SOURCE/'image/Dockerfile', context/'Dockerfile')
    shutil.copyfile(BUILD/'minis-agent', context/'minis-agent')
    image = 'minis-microterm:local-' + work.name.lower()
    run('docker', 'build', '--platform', 'linux/arm64', '-t', image, context)
    env = dict(os.environ, TINYARM_DIR=str(arm), EXT4_TEMPLATE_DOCKER_IMAGE='alpine:3.25',
               PACK_NO_RUNC='1', NO_VMTOUCH='true', NO_BINFMT='true', VM_MEMORY_SIZE_MB='1024',
               VM_CONSOLES='2', VM_PORTS='4', BROTLI_LEVEL='0', LINUX_LOCALVERSION='-minis.2',
               VM_CONFIG_EXTRA='    balloon: true,',
               LABEL='Minis machine', TMPDIR=str(work))
    pack = work/'pack'
    run('bash', web/'scripts/build-ext4-template.sh', dest/'microterm-ext4-template.mtsparse.gz', env=env)
    run('bash', web/'scripts/bake-pack.sh', '--image', image, '--name', 'minis-machine', pack, env=env)
    manifest = json.loads((pack/'manifest.json').read_bytes())
    shutil.copyfile(pack/manifest['config']['file'], dest/'config')
    manifest['config']['file'] = 'config'
    for item in image_files(manifest):
        raw = pack/item['file']
        item['file'] = raw.name + '.gz'
        output = dest/item['file']
        with output.open('wb') as f, gzip.GzipFile('', 'wb', 6, f, mtime=0) as z:
            z.write(raw.read_bytes())
        item['compressedBytes'] = output.stat().st_size
    return manifest


def reuse_image(dest):
    manifest = json.loads((SOURCE/'boot.json').read_bytes())
    for name in ['config', 'microterm-ext4-template.mtsparse.gz', *(i['file'] for i in image_files(manifest))]:
        shutil.copyfile(ROOT/'files'/name, dest/name)
    return manifest


def listing(folder):
    result = {}
    for path in sorted(folder.rglob('*')):
        if path.is_file():
            data = path.read_bytes()
            result[path.relative_to(folder).as_posix()] = {'sha256':sha(data), 'bytes':len(data)}
    return result


def verify(tree):
    meta = json.loads((tree/'files.json').read_bytes())
    m = meta['manifest']
    folder = tree/'files'
    actual = listing(folder)
    require(actual == meta['files'], 'Resource set, size or digest mismatch')
    require(not any(k.startswith('jit-lib.') for k in actual), 'Unreviewed optional code library')
    require((tree/'provider.js').read_bytes() == bundle(), 'Provider is stale')
    for path in folder.rglob('*.js'):
        run('node', '--check', path)
    run('node', '-e', "new WebAssembly.Module(require('fs').readFileSync(process.argv[1]))", folder/'tinyarm.wasm')
    tag = actual['tinyarm.wasm']['sha256'][:16]
    require(f"self.WASM_TAG = '{tag}'" in (folder/'microterm-worker.js').read_text(), 'Wasm ABI tag mismatch')
    c = m['config']
    require(actual[c['file']] == {'sha256':c['sha256'], 'bytes':c['bytes']}, 'Bad boot config')
    disk = hashlib.sha256()
    offset = 0
    for item in image_files(m):
        name = item['file']
        data = gzip.decompress((folder/name).read_bytes())
        require(len(data)==item['uncompressedBytes'] and sha(data)==item['sha256'], 'Bad payload: '+name)
        require(actual[name]['bytes']==item['compressedBytes'], 'Bad size: '+name)
        if item is not m['kernel']:
            require(item['offset']==offset, 'Non-contiguous boot disk')
            disk.update(data)
            offset += len(data)
    require(disk.hexdigest()==m['rootfs']['sha256'] and offset==m['rootfs']['totalBytes'], 'Bad boot disk')
    print(f'Verified {len(actual)} assets, kernel and boot disk. Provider SHA-256:', sha(bundle()))


def build(full):
    with tempfile.TemporaryDirectory(dir=BUILD) as tmp:
        work = Path(tmp)
        stage = work/'stage'
        assets = stage/'files'
        assets.mkdir(parents=True)
        (stage/'provider.js').write_bytes(bundle())
        emulator(work, assets)
        if full:
            build_agent()
            manifest = new_image(work, assets)
        else:
            manifest = reuse_image(assets)
        meta = dict(manifest=manifest, files=listing(assets))
        (stage/'files.json').write_text(json.dumps(meta, indent=1))
        verify(stage)
        for folder in (stage, DIST):
            require(not folder.is_symlink(), 'Invalid build destination')
        if DIST.exists():
            DIST.rename(work/'old-dist')
        stage.rename(DIST)


def main():
    p = argparse.ArgumentParser()
    p.add_argument('command', choices=['provider','agent','build','full','verify','check'])
    task = p.parse_args().command
    BUILD.mkdir(exist_ok=True)
    if task == 'provider':
        (BUILD/'provider.js').write_bytes(bundle())
    elif task == 'agent':
        build_agent()
    elif task == 'verify':
        verify(ROOT)
    elif task == 'check':
        verify(ROOT)
        verify(DIST)
        for path in ('provider.js','files.json'):
            require((DIST/path).read_bytes() == (ROOT/path).read_bytes(), f'Differs: {path}')
        require(listing(DIST/'files') == listing(ROOT/'files'), 'Asset mismatch')
        print('Release files match the local rebuild.')
    else:
        build(task=='full')


if __name__=='__main__':
    main()

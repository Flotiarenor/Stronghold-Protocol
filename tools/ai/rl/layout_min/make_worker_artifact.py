"""Build a versioned minimal worker archive keyed by the current git commit.

Tracked code comes from the working tree; ignored browser-recorder data is included
as an immutable blob and accounted for by the manifest checksum.  The archive name
contains the commit hash and the manifest records dirty state.
"""
from __future__ import annotations
import hashlib, json, subprocess, sys, zipfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[4]
OUT = ROOT / 'tools/ai/rl/out/layout-min'


def git(*args):
    try:
        return subprocess.check_output(['git', *args], cwd=ROOT, text=True).strip()
    except Exception:
        return ''


def main():
    commit = git('rev-parse', 'HEAD')
    short = commit[:8] if commit else 'nogit'
    dirty = bool(git('status', '--porcelain'))
    files = []
    for d in ['server', 'shared', 'data/versions/act3autochess-v3_1_1', 'tools/ai/rl/lab',
              'tools/ai/rl/layout_min', 'tools/ai/rl/out/browser-recorder']:
        files.extend(p for p in (ROOT / d).rglob('*') if p.is_file() and p.suffix != '.pyc')
    # heuristic-clear remote replay data (fixed ai-arm ABYSS R5-R13 states, read-only)
    clear_data = ROOT / 'tools/ai/rl/out/heuristic-clear/cleared-states-r5-r13.jsonl'
    if clear_data.exists():
        files.append(clear_data)
    for f in ['tools/ai/rl/rl-layout-env.mjs', 'package.json',
              'tools/ai/rl/bot-unit-score.mjs', 'tools/ai/rl/unit-score-v0.mjs',
              'tools/ai/rl/obs.mjs', 'tools/ai/rl/out/unit-score-integration/model.json']:
        files.append(ROOT / f)
    suffix = ''
    if '--suffix' in sys.argv:
        suffix = sys.argv[sys.argv.index('--suffix') + 1]
    out = OUT / f'stronghold-worker-{short}{suffix}.zip'
    with zipfile.ZipFile(out, 'w', zipfile.ZIP_DEFLATED, compresslevel=6) as z:
        for p in files:
            z.write(p, p.relative_to(ROOT).as_posix())
    sha = hashlib.sha256(out.read_bytes()).hexdigest()
    manifest = {
        'schema': 'stronghold-worker-artifact/1',
        'git_commit': commit,
        'git_short': short,
        'git_dirty': dirty,
        'artifact': out.name,
        'sha256': sha,
        'bytes': out.stat().st_size,
        'includes': {
            'tracked_dirs': ['server', 'shared', 'data/versions/act3autochess-v3_1_1', 'tools/ai/rl/lab', 'tools/ai/rl/layout_min'],
            'ignored_recording_data': 'tools/ai/rl/out/browser-recorder',
        },
        'note': 'browser-recorder is ignored runtime data and is not available in git archive; the manifest hash covers the whole archive.',
    }
    (OUT / 'worker-manifest.json').write_text(json.dumps(manifest, ensure_ascii=False, indent=2), encoding='utf8')
    (OUT / f'stronghold-worker-{short}.zip.sha256').write_text(f'{sha}  {out.name}\n', encoding='ascii')
    print(json.dumps(manifest, ensure_ascii=False, indent=2))


if __name__ == '__main__':
    main()

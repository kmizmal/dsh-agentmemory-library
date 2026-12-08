#!/usr/bin/env python3
"""Backfill missing memsearch summaries from DSH session transcripts.

Scans every project listed in agentmemory-memsearch.json, finds memory entries
whose body is a ``Memory summary unavailable:`` placeholder, reconstructs the
turn from the DSH session transcript (zstd-compressed JSONL), asks
``memsearch summarize --plugin dsh`` for a summary, and replaces only the
placeholder line in place.

The command is idempotent: a persistent cache keyed by session/turn avoids
paying for the same summary twice, and entries that already contain a real
summary are left untouched.
"""
from __future__ import annotations

import argparse
import concurrent.futures
import json
import os
import re
import subprocess
import sys
import threading
import tempfile
import shutil
import stat
from contextlib import contextmanager
import time
from datetime import datetime, timezone
from pathlib import Path

CONFIG_PATH = Path(os.environ.get("AGENTMEMORY_MEMSEARCH_CONFIG", Path.home() / ".config" / "agentmemory-memsearch.json"))
CACHE_PATH = Path(os.environ.get("MEMSEARCH_SUMMARY_CACHE", Path.home() / ".local" / "state" / "agentmemory-library" / "summary-cache.json"))
ZSTD = os.environ.get('AGENTMEMORY_ZSTD') or shutil.which('zstd') or 'zstd'


def local_path(text) -> Path:
    if not isinstance(text, str) or not Path(text).is_absolute() or (os.name == 'nt' and not re.match(r'^[A-Za-z]:[\\/]', text)):
        raise ValueError('expected an absolute local path, not UNC or a drive-relative path')
    return Path(text)


def session_path(db, session, root):
    root = local_path(root).resolve(strict=True)
    path = local_path(db)
    if not re.fullmatch(r'[\w.-]+', session) or session in ('.', '..'):
        raise ValueError('invalid session ID')
    if not re.fullmatch(r'session\.v\d+\.jsonl\.zstd', path.name) or path.parent.name != session:
        raise ValueError('expected <session>/session.vN.jsonl.zstd')
    if not path.is_relative_to(root) or '..' in path.parts:
        raise ValueError('transcript is outside the configured sessions root')
    # Check lexical containment before resolving an untrusted transcript address.
    if path.resolve(strict=True) != path or not path.is_file():
        raise ValueError('transcript is redirected or is not a regular file')
MEMSEARCH_PYTHON = Path(
    os.environ.get(
        "MEMSEARCH_PYTHON",
        Path.home() / "AppData" / "Roaming" / "uv" / "tools" / "memsearch" / "Scripts" / "python.exe",
    )
)
CAPTURE_MAX_CHARS = 6000
ANCHOR_RE = re.compile(
    r"^<!-- session:(?P<session>\S+) turn:(?P<turn>\d+) db:(?P<db>.+?) -->\r?\n"
    r"- Memory summary unavailable:[^\r\n]*(?:\r?\n)?",
    re.MULTILINE,
)

_lock = threading.Lock()
_cache: dict[str, dict] = {}


def load_cache() -> None:
    global _cache
    _cache = json.loads(CACHE_PATH.read_text('utf-8-sig')) if CACHE_PATH.exists() else {}
    if not isinstance(_cache, dict) or not all(isinstance(v, dict) for v in _cache.values()):
        raise ValueError('Invalid summary cache; not overwriting it')
    for entry in _cache.values():
        if isinstance(entry.get("summary"), str):
            entry["summary"] = entry["summary"].replace("\r\n", "\n").replace("\r", "\n")


class Conflict(Exception):
    pass


def atomic_write(path: Path, content: bytes, expected: bytes | None = None) -> None:
    with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as out:
        tmp = Path(out.name)
        try:
            out.write(content)
        except BaseException:
            out.close()
            tmp.unlink(missing_ok=True)
            raise
    try:
        if path.exists():
            tmp.chmod(stat.S_IMODE(path.stat().st_mode))
        if expected is not None and path.read_bytes() != expected:
            raise Conflict(f'日记在扫描后变更，已保留并跳过：{path}')
        os.replace(tmp, path)
    finally:
        tmp.unlink(missing_ok=True)


def save_cache() -> None:
    if not _cache:
        return
    content = (json.dumps(_cache, ensure_ascii=False, indent=2) + '\n').encode('utf-8')
    if not CACHE_PATH.exists() or content != CACHE_PATH.read_bytes():
        atomic_write(CACHE_PATH, content)


@contextmanager
def run_lock():
    CACHE_PATH.parent.mkdir(parents=True, exist_ok=True)
    lock = CACHE_PATH.with_name(CACHE_PATH.name + '.lock')
    try:
        stream = lock.open('x', encoding='ascii')
    except FileExistsError:
        raise Conflict(f'回填锁已存在；先检查进程，勿同时运行：{lock}') from None
    try:
        with stream:
            stream.write(str(os.getpid()))
        yield
    finally:
        lock.unlink()


def cache_key(session: str, turn: int) -> str:
    return f"{session}|{turn}"


def project_files(only: str | None = None) -> list[Path]:
    cfg = json.loads(CONFIG_PATH.read_text('utf-8-sig'))
    out = []
    for project in cfg['projects']:
        path = project if isinstance(project, str) else project['path']
        name = path if isinstance(project, str) else project.get('label', '')
        root = local_path(path)
        if only and only.casefold() not in (name + ' ' + path).casefold():
            continue
        memory = root / '.memsearch' / 'memory'
        if not memory.is_dir():
            continue
        # The project root is configured; its children must stay beneath it.
        if memory.resolve() != root.resolve() / '.memsearch' / 'memory':
            raise ValueError(f'拒绝重定向语料目录：{memory}')
        for md in sorted(memory.glob('*.md')):
            if not md.is_file() or md.is_symlink() or md.resolve() != memory.resolve() / md.name:
                raise ValueError(f'拒绝链接或非普通语料文件：{md}')
            out.append(md)
    return list(dict.fromkeys(out))


def load_events(session_file: Path) -> list[dict]:
    if not session_file.is_file():
        raise FileNotFoundError(str(session_file))
    raw = subprocess.run(
        [str(ZSTD), "-dc", str(session_file)],
        check=True,
        capture_output=True,
    ).stdout
    events = []
    for line in raw.decode("utf-8").splitlines():
        line = line.strip()
        if line:
            events.append(json.loads(line))
    return events


_event_cache: dict[str, list[dict]] = {}


def events_for(path: Path) -> list[dict]:
    key = os.path.normcase(str(path.resolve()))
    with _lock:
        if key in _event_cache:
            return _event_cache[key]
    events = load_events(path)
    with _lock:
        _event_cache[key] = events
    return events


def text_from_content(content) -> str:
    if not isinstance(content, list):
        return ""
    parts = []
    for block in content:
        if isinstance(block, dict) and block.get("type") == "text":
            text = block.get("text")
            if isinstance(text, str) and text.strip():
                parts.append(text.strip())
    return "\n".join(parts)


def render_turn(events: list[dict], turn: int) -> str | None:
    start = end = None
    for i, event in enumerate(events):
        if event.get("type") == "turn/start" and (event.get("data") or {}).get("turn") == turn:
            start = i
        elif event.get("type") == "turn/end" and (event.get("data") or {}).get("turn") == turn:
            end = i
            break
    if start is None or end is None or end <= start:
        return None
    lines = [f"=== Turn {turn} ==="]
    has_user = False
    for event in events[start + 1 : end]:
        etype = event.get("type")
        data = event.get("data") or {}
        if etype == "user/message":
            if (data.get("source") or {}).get("kind") != "user":
                continue
            text = text_from_content(data.get("content"))
            if text:
                lines.extend(["", "[User]: " + text])
                has_user = True
        elif etype == "assistant/message":
            text = text_from_content((data.get("message") or {}).get("content"))
            if text:
                lines.extend(["", "[Assistant]: " + text])
        elif etype == "tool/call" and data.get("name"):
            lines.extend(["", "[Tool call]: " + str(data["name"])])
    if not has_user:
        return None
    return "\n".join(lines).strip()[:CAPTURE_MAX_CHARS]


def run_summary(rendered: str, timeout: int = 180) -> str:
    env = os.environ.copy()
    env["PYTHONUTF8"] = "1"
    env["PYTHONIOENCODING"] = "utf-8"
    if MEMSEARCH_PYTHON.is_file():
        command = [str(MEMSEARCH_PYTHON), "-m", "memsearch"]
    else:
        command = ["memsearch"]
    proc = subprocess.run(
        command + ["summarize", "--plugin", "dsh", "--agent-name", "DeepSeek Harness"],
        input=rendered.encode("utf-8"),
        capture_output=True,
        timeout=timeout,
        env=env,
    )
    if proc.returncode != 0:
        raise RuntimeError(proc.stderr.decode("utf-8", "replace").strip()[:500] or f"exit {proc.returncode}")
    out = proc.stdout.decode("utf-8", "replace").replace("\r\n", "\n").replace("\r", "\n").strip()
    if not out:
        raise RuntimeError("empty summary")
    return out


def summarize_one(session: str, turn: int, db: str) -> tuple[str, str] | None:
    key = cache_key(session, turn)
    with _lock:
        cached = _cache.get(key)
    if cached and cached.get('summary'):
        if cached.get('source') != db:
            raise Conflict(f'缓存来源与当前锚点不符：{key}')
        return key, cached['summary']
    session_file = Path(db)
    events = events_for(session_file)
    rendered = render_turn(events, turn)
    if not rendered:
        return None
    # A timed-out request may already have been billed: don't auto-replay it.
    summary = run_summary(rendered)
    with _lock:
        _cache[key] = {'summary': summary, 'model': None,
                       'generatedAt': datetime.now(timezone.utc).isoformat(), 'source': db}
    return key, summary


def main() -> int:
    parser = argparse.ArgumentParser()
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument('--dry-run', action='store_true', help='list candidates only (default)')
    mode.add_argument('--apply', action='store_true', help='allow sending selected turns to the configured summarizer and replacing placeholders')
    parser.add_argument('--sessions-root', default=os.environ.get('AGENTMEMORY_SESSIONS_ROOT'), help='trusted absolute local DSH sessions root; required with --apply')
    parser.add_argument("--only", help="only process project label or path substring")
    parser.add_argument("--workers", type=int, default=4)
    parser.add_argument("--limit", type=int, default=0, help="max summaries to generate (0 = all)")
    args = parser.parse_args()

    if args.limit < 0 or args.workers < 1:
        parser.error('limit must be nonnegative and workers positive')
    try:
        if args.apply:
            if not args.sessions_root:
                parser.error('--apply requires --sessions-root or AGENTMEMORY_SESSIONS_ROOT')
            with run_lock():
                load_cache()
                return process(args)
        return process(args)
    except (OSError, ValueError, Conflict) as exc:
        print(f'FAIL {exc}', file=sys.stderr)
        return 1


def process(args) -> int:
    jobs: list[tuple[str, int, str]] = []
    snapshots = {}
    file_matches: dict[Path, list[re.Match]] = {}
    for md in project_files(args.only):
        raw = md.read_bytes()
        text = raw.decode('utf-8')
        matches = list(ANCHOR_RE.finditer(text))
        if matches:
            snapshots[md] = raw
            file_matches[md] = matches
            for m in matches:
                jobs.append((m.group("session"), int(m.group("turn")), m.group("db")))

    # Deduplicate identical session/turn pairs across files.
    unique: dict[str, tuple[str, int, str]] = {}
    for session, turn, db in jobs:
        if unique.setdefault(cache_key(session, turn), (session, turn, db))[2] != db:
            raise Conflict(f'多个不同来源共用 {session}|{turn} 锚点，未回填')
    print(f"files={len(file_matches)} placeholder_entries={len(jobs)} unique_turns={len(unique)}", flush=True)
    if not args.apply:
        for key in list(unique)[:20]:
            print("  ", key)
        return 0

    todo = list(unique.values())
    if args.limit:
        todo = todo[: args.limit]
    for session, turn, db in todo:
        session_path(db, session, args.sessions_root)
    generated: dict[str, str] = {}
    errors = 0
    if todo:
        with concurrent.futures.ThreadPoolExecutor(max_workers=max(1, args.workers)) as pool:
            futures = {pool.submit(summarize_one, s, t, d): (s, t) for s, t, d in todo}
            done = 0
            for future in concurrent.futures.as_completed(futures):
                done += 1
                try:
                    result = future.result()
                    if result is None:
                        raise ValueError('no complete user turn found')
                    generated[result[0]] = result[1]
                except Exception as exc:
                    errors += 1
                    print(f'FAIL {futures[future]}: {exc}', file=sys.stderr)
                if done % 10 == 0 or done == len(todo):
                    print(f"  summarized {done}/{len(todo)}", flush=True)
        save_cache()

    # Replace placeholders now that we have summaries.
    replaced = 0
    skipped = 0
    for md, matches in file_matches.items():
        text = snapshots[md].decode('utf-8')
        chunks = []
        cursor = 0
        changed = 0
        for m in matches:
            key = cache_key(m.group("session"), int(m.group("turn")))
            summary = generated.get(key)
            if summary:
                summary = summary.replace("\r\n", "\n").replace("\r", "\n").strip()
            if not summary:
                skipped += 1
                continue
            chunks.append(text[cursor : m.start()])
            anchor = m.group(0)
            # Keep the anchor line, drop the placeholder line.
            nl = '\r\n' if '\r\n' in anchor else '\n'
            anchor_line = anchor.splitlines()[0] + nl
            chunks.append(anchor_line + summary.strip().replace('\n', nl) + (nl if anchor.endswith('\n') else ''))
            cursor = m.end()
            changed += 1
        if changed:
            chunks.append(text[cursor:])
            new_text = "".join(chunks)
            try:
                atomic_write(md, new_text.encode('utf-8'), expected=snapshots[md])
                replaced += changed
            except Conflict as exc:
                print(exc, file=sys.stderr)
                errors += 1
    print(f'replaced={replaced} skipped={skipped} errors={errors} cache={len(_cache)}', flush=True)
    return int(errors != 0)


if __name__ == "__main__":
    raise SystemExit(main())

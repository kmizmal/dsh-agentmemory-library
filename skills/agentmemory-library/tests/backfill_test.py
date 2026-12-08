"""Synthetic corpus; all transcript loads and summary calls are replaced locally."""
import importlib.util, json, os, sys, tempfile, unittest
from pathlib import Path
from unittest.mock import patch

script = Path(__file__).resolve().parents[1] / 'scripts/backfill-memsearch-summaries.py'
spec = importlib.util.spec_from_file_location('backfill', script)
b = importlib.util.module_from_spec(spec); spec.loader.exec_module(b)

class Tests(unittest.TestCase):
    def setUp(self):
        td = tempfile.TemporaryDirectory(); self.addCleanup(td.cleanup); self.root = Path(td.name)
        self.md = self.root / 'proj/.memsearch/memory/day.md'; self.md.parent.mkdir(parents=True)
        self.sessions = self.root / 'sessions'; session = self.sessions / 'one/session.v4.jsonl.zstd'; session.parent.mkdir(parents=True); session.touch(); env = patch.dict(os.environ, {'AGENTMEMORY_SESSIONS_ROOT':str(self.sessions)});env.start();self.addCleanup(env.stop)
        self.before = f'# day\r\n### 12:00\r\n<!-- session:one turn:1 db:{session} -->\r\n- Memory summary unavailable: fail\r\n'.encode(); self.md.write_bytes(self.before)
        self.conf = self.root / 'conf.json'; self.conf.write_text(json.dumps({'projects':[{'path':str(self.root/'proj'),'label':'example'}]})); b.CONFIG_PATH = self.conf
        b.CACHE_PATH = self.root/'cache.json'; b._cache = {}; b._event_cache = {}
        for p in [patch.object(b, 'events_for',return_value=[]),patch.object(b,'render_turn',return_value='synthetic'),patch.object(b.time,'sleep')]: p.start(); self.addCleanup(p.stop)
    def run_cli(self, *args):
        with patch.object(sys,'argv',['backfill',*args]):
            try: return b.main()
            except SystemExit as exc: return exc.code
    def test_no_apply_does_not_access_model(self):
        with patch.object(b,'run_summary',return_value='unexpected') as model:
            self.run_cli(); self.assertEqual(model.call_count,0); self.assertFalse(b.CACHE_PATH.exists()); self.assertEqual(self.md.read_bytes(),self.before)
    def test_concurrent_edit_is_not_overwritten(self):
        def change(_): self.md.write_bytes(b'inserted\r\n'+self.before); return 'filled'
        with patch.object(b,'run_summary',side_effect=change):
            self.assertNotEqual(self.run_cli('--apply'),0); self.assertEqual(self.md.read_bytes(),b'inserted\r\n'+self.before)
    def test_string_project_and_cache_and_newlines(self):
        self.conf.write_text(json.dumps({'projects':[str(self.root/'proj')]}));
        with patch.object(b,'run_summary',return_value='first\nsecond') as model:
            self.assertEqual(self.run_cli('--apply'),0); self.assertEqual(self.md.read_bytes(),self.before.replace(b'- Memory summary unavailable: fail',b'first\r\nsecond')); self.assertIsNone(json.loads(b.CACHE_PATH.read_text())['one|1']['model']);self.assertEqual(self.run_cli('--apply'),0);self.assertEqual(model.call_count,1)
    def test_failures_are_visible(self):
        with patch.object(b,'run_summary',side_effect=RuntimeError('fixture failure')): self.assertNotEqual(self.run_cli('--apply'),0); self.assertEqual(self.md.read_bytes(),self.before)
    def test_refuses_transcript_outside_trusted_root_before_any_model_call(self):
        outside=self.root/'outside/one/session.v4.jsonl.zstd';outside.parent.mkdir(parents=True);outside.touch();self.md.write_bytes(self.before.replace(str(self.sessions).encode(),str(self.root/'outside').encode()))
        with patch.object(b,'run_summary') as model:
            self.assertNotEqual(self.run_cli('--apply'),0);model.assert_not_called();self.assertFalse(b.CACHE_PATH.exists())
    def test_dry_run_is_inert(self):
        with patch.object(b,'run_summary') as model: self.assertEqual(self.run_cli('--dry-run'),0);model.assert_not_called();self.assertFalse(b.CACHE_PATH.exists())

if __name__ == '__main__': unittest.main()

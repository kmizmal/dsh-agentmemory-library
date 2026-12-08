"""Offline documentation contract. No plugin calls, home config, or real vault."""
from pathlib import Path
import unittest

ROOT = Path(__file__).resolve().parents[1]
SKILL = (ROOT / 'SKILL.md').read_text(encoding='utf-8')


class SkillContract(unittest.TestCase):
    def test_discovery_exposes_both_triggers_without_host_defaults(self):
        desc = next(x for x in SKILL.splitlines() if x.startswith('description:'))
        self.assertIn('上次', desc)
        self.assertIn('归档', desc)
        self.assertNotRegex(desc, r'/root/|library_publish|https?://')

    def test_main_guide_prefers_shared_tool_interfaces(self):
        self.assertIn('在 DSH 用原生 `library_*`', SKILL)
        self.assertIn('AgentMemory MCP', SKILL)
        self.assertIn('脚本只保留本地兼容回退和维护入口', SKILL)

    def test_backend_decision_is_available_before_archiving(self):
        for term in ('library_status', 'local', 'cloud', 'obsidian', 'stale', '只读'):
            with self.subTest(term=term):
                self.assertIn(term, SKILL)

    def test_main_guide_separates_search_visibility_from_maintenance(self):
        self.assertIn('不必发布', SKILL)
        self.assertNotIn('library_publish` 退出码 0', SKILL)
        self.assertNotRegex(SKILL, r'node sync\.mjs --(?:force|prune)')

    def test_maintenance_guides_exist_and_are_linked(self):
        for name in ('local-maintenance.md', 'deployment-history.md'):
            with self.subTest(name=name):
                rel = 'references/' + name
                self.assertIn('](' + rel + ')', SKILL)
                self.assertTrue((ROOT / rel).is_file())


if __name__ == '__main__':
    unittest.main()

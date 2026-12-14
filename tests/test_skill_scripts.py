"""Every script a SKILL.md tells the agent to run directly must be executable and start with a
shebang. A skill that answers `Permission denied` makes the agent burn tokens on workarounds."""

from pathlib import Path
import os
import re
import unittest

ROOT = Path(__file__).resolve().parents[1]
SKILLS = ROOT / "skills"
# `scripts/x` not preceded by an interpreter (python3 scripts/x, node scripts/x, bash scripts/x)
DIRECT = re.compile(r"(?<![\w./-])(?<!python3 )(?<!python )(?<!node )(?<!bash )(?<!sh )scripts/([A-Za-z0-9_.-]+)")


def find_script(doc, name):
    """The script in the doc's own skill, else in any skill (a skill may point at another's)."""
    own = doc.parent / "scripts" / name
    if own.is_file():
        return own
    return next(iter(SKILLS.glob(f"*/scripts/{name}")), None)


class SkillScripts(unittest.TestCase):
    def test_directly_invoked_scripts_are_executable(self):
        checked = 0
        for doc in sorted(SKILLS.glob("*/*.md")):
            for name in sorted(set(DIRECT.findall(doc.read_text()))):
                with self.subTest(doc=str(doc.relative_to(ROOT)), script=name):
                    script = find_script(doc, name)
                    self.assertIsNotNone(script, f"{doc.name} mentions missing scripts/{name}")
                    rel = script.relative_to(ROOT)
                    has_shebang = script.read_bytes()[:2] == b"#!"
                    if script.suffix == ".sh":
                        self.assertTrue(has_shebang, f"{rel} has no shebang")
                    # A script without a shebang is a module loaded by another script, not run directly.
                    if has_shebang:
                        self.assertTrue(os.access(script, os.X_OK), f"{rel} is not executable (chmod 755)")
                        checked += 1
        self.assertGreater(checked, 0, "found no script references; the pattern is stale")

    def test_mobile_client_is_covered(self):
        self.assertIn("mobile.sh", (SKILLS / "mobile-verification/SKILL.md").read_text())
        self.assertTrue(os.access(SKILLS / "mobile-verification/scripts/mobile.sh", os.X_OK))


if __name__ == "__main__":
    unittest.main()

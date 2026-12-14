"""Offline policy tests: python3 -m unittest discover -s tests -v."""

import contextlib
import io
from pathlib import Path
import runpy
import unittest
from unittest.mock import patch

GUARD = runpy.run_path(str(Path(__file__).resolve().parents[1] / "bin" / "gh"))


class GhGuardTests(unittest.TestCase):
    def test_read_commands(self):
        for args in (
            [], ["--version"], ["--help"],
            ["repo", "view"], ["repo", "list", "owner"],
            ["-R", "owner/repo", "pr", "view", "123"],
            ["--repo=owner/repo", "pr", "diff", "123"],
            ["-Rowner/repo", "issue", "list"],
            ["pr", "checks", "123", "--watch"],
            ["run", "view", "123", "--log"],
            ["release", "download", "v1"],
            ["search", "code", "query"],
        ):
            with self.subTest(args=args):
                self.assertTrue(GUARD["allowed"](args))

    def test_issue_management(self):
        for command in (
            "issue create --title test --body description",
            "issue edit 1 --title updated --add-label bug",
            "issue delete 1 --yes", "issue close 1", "issue reopen 1",
            "issue comment 1 --body reply", "issue lock 1", "issue unlock 1",
            "issue pin 1", "issue unpin 1", "issue transfer 1 owner/other",
            "-R owner/repo issue create --body-file issue.md",
            "issue edit 1 -R owner/repo --body-file issue.md",
        ):
            with self.subTest(command=command):
                self.assertTrue(GUARD["allowed"](command.split()))

    def test_writes_and_escape_hatches(self):
        for command in (
            "repo create test --public", "repo delete owner/repo --yes",
            "repo edit --visibility public", "repo archive", "repo rename x",
            "repo fork", "repo sync", "pr create", "pr merge 1", "pr close 1",
            "pr review 1 --approve", "issue develop 1", "issue unknown",
            "issue create --web",
            "release create v1", "release delete v1", "run rerun 1", "run cancel 1",
            "workflow run ci", "workflow disable ci", "secret set X", "variable set X",
            "api user/repos -X POST", "api graphql", "api repos/owner/repo",
            "alias set x !sh", "extension exec x", "auth token", "config set x y",
            "unknown view", "repo unknown", "--repo", "--repo --help",
            "--hostname github.com repo delete x", "repo view --web", "pr view -w",
            "repo view --web=true", "my-alias", "-R owner/repo repo delete x",
        ):
            with self.subTest(command=command):
                self.assertFalse(GUARD["allowed"](command.split()))

    def test_denial_does_not_execute_gh(self):
        with patch("sys.argv", ["gh", "repo", "delete", "x"]), patch("os.execve") as execute:
            with contextlib.redirect_stderr(io.StringIO()) as stderr:
                self.assertEqual(GUARD["main"](), 126)
            self.assertIn("blocked", stderr.getvalue())
            execute.assert_not_called()

    def test_delegation_uses_fixed_binary_and_safe_config(self):
        with patch("sys.argv", ["gh", "repo", "view"]), patch("os.execve") as execute:
            with patch.dict("os.environ", {"GH_CONFIG_DIR": "/tmp/unsafe", "GH_PAGER": "sh", "GH_TOKEN": "test"}):
                GUARD["main"]()
            binary, args, env = execute.call_args.args
            self.assertEqual(binary, "/usr/bin/gh")
            self.assertEqual(args, ["gh", "repo", "view"])
            self.assertEqual(env["GH_CONFIG_DIR"], "/etc/pis-gh")
            self.assertEqual(env["GH_PAGER"], "cat")
            self.assertEqual(env["GH_TOKEN"], "test")

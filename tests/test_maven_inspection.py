"""Offline tests for inspection without Maven or a working project parent POM."""

from pathlib import Path
import runpy
import shutil
import subprocess
import unittest
from unittest.mock import patch
import zipfile

HELPER = runpy.run_path(str(
    Path(__file__).resolve().parents[1] / "skills/maven-inspection/scripts/fetch.py"
))
FETCH = HELPER["fetch"]


class MavenInspectionTests(unittest.TestCase):
    def test_exact_source_and_binary_paths(self):
        path = "net/coobird/thumbnailator/0.4.21/thumbnailator-0.4.21"
        self.assertEqual(HELPER["artifact_path"]("net.coobird:thumbnailator:0.4.21"), path + "-sources.jar")
        self.assertEqual(HELPER["artifact_path"]("net.coobird:thumbnailator:0.4.21", True), path + ".jar")

    def test_invalid_or_non_exact_coordinates(self):
        for coordinates in (
            "g:a", "g:a:1:sources", "../g:a:1", "g:../a:1", "g:a:../1",
            "g:a:1?token=x", "g:a:1-SNAPSHOT", "g:a:LATEST", "g:a:RELEASE",
        ):
            with self.subTest(coordinates=coordinates), self.assertRaises(ValueError):
                HELPER["artifact_path"](coordinates)

    def test_fetch_does_not_invoke_maven_or_require_project(self):
        for binary in (False, True):
            with self.subTest(binary=binary):
                def download(command, check):
                    self.assertTrue(check)
                    self.assertEqual(command[0], "curl")
                    self.assertEqual(command[-1], HELPER["MIRROR"] + "/" + HELPER["artifact_path"]("net.coobird:thumbnailator:0.4.21", binary))
                    target = Path(command[command.index("--output") + 1])
                    self.assertEqual(target.parent.parent, Path("/tmp"))
                    with zipfile.ZipFile(target, "w") as jar:
                        jar.writestr("Example.class" if binary else "Example.java", "fixture")

                with patch.object(subprocess, "run", side_effect=download) as run:
                    target = FETCH("net.coobird:thumbnailator:0.4.21", binary)
                try:
                    self.assertTrue(zipfile.is_zipfile(target))
                    self.assertEqual(run.call_count, 1)
                finally:
                    shutil.rmtree(target.parent)

    def test_failed_or_invalid_download_is_removed_without_retry(self):
        for failure in ("http", "html", "empty"):
            targets = []

            def download(command, check):
                target = Path(command[command.index("--output") + 1])
                targets.append(target)
                if failure == "http":
                    raise subprocess.CalledProcessError(22, command)
                if failure == "html":
                    target.write_text("<html>login required</html>")
                else:
                    with zipfile.ZipFile(target, "w"):
                        pass

            with self.subTest(failure=failure), patch.object(subprocess, "run", side_effect=download) as run:
                with self.assertRaises((subprocess.CalledProcessError, zipfile.BadZipFile, ValueError)):
                    FETCH("net.coobird:thumbnailator:0.4.21")
                self.assertEqual(run.call_count, 1)
                self.assertFalse(targets[0].parent.exists())


if __name__ == "__main__":
    unittest.main()

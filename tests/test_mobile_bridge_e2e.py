"""End-to-end: the real bin/pis-mobile-bridge process, driven by skills/.../mobile.sh, with fake
adb/xcrun on PATH that record their argv. Needs node, curl and jq; skipped otherwise."""

from pathlib import Path
import json
import os
import secrets
import shutil
import subprocess
import tempfile
import time
import unittest

ROOT = Path(__file__).resolve().parents[1]
BRIDGE = ROOT / "bin/pis-mobile-bridge"
CLIENT = ROOT / "skills/mobile-verification/scripts/mobile.sh"
NODE = shutil.which("node")

FAKE_ADB = r"""#!/bin/sh
printf '%s\n' "$*" >> "$(dirname "$0")/../calls"
case "$*" in
  "devices -l") printf 'List of devices attached\nemulator-5554 device model:sdk\nR58M123ABC device usb:1-1 model:phone\n' ;;
  *screencap*) printf '\211PNG\r\n\032\nfake' ;;
  *logcat*) printf 'l1\nl2\n' ;;
  *uiautomator*)
    # like real `uiautomator dump /dev/tty`: the XML, then a status line (or only an error)
    if [ -e "$(dirname "$0")/../ui-error" ]; then
      printf 'ERROR: null root node returned by UiTestAutomationBridge.\n'
    else
      printf '%s\n' "<?xml version='1.0' encoding='UTF-8' standalone='yes' ?>"
      printf '<hierarchy rotation="0">'
      printf '<node text="Sign in" resource-id="com.example:id/login" class="android.widget.Button" content-desc="" clickable="true" enabled="true" bounds="[100,200][500,300]" />'
      printf '<node text="" resource-id="com.example:id/region" class="android.widget.TextView" content-desc="Region, Schweiz" clickable="true" enabled="true" bounds="[0,400][1080,500]" />'
      printf '<node text="Close" resource-id="" class="android.widget.Button" content-desc="" clickable="true" enabled="true" bounds="[0,600][200,700]" />'
      printf '<node text="Close" resource-id="" class="android.widget.Button" content-desc="" clickable="true" enabled="true" bounds="[0,800][200,900]" />'
      printf '<node text="Save" resource-id="" class="android.widget.Button" content-desc="" clickable="true" enabled="false" bounds="[0,1000][200,1100]" />'
      printf '</hierarchy>UI hierchary dumped to: /dev/tty\n'
    fi ;;
esac
"""
FAKE_IDB = r"""#!/bin/sh
printf 'idb %s\n' "$*" >> "$(dirname "$0")/../calls"
case "$*" in
  "ui describe-all --udid SIM-1 --json")
    printf '[{"type":"Button","AXLabel":"Go","AXUniqueId":"go","enabled":true,"frame":{"x":10,"y":20,"width":100,"height":44}}]' ;;
esac
"""
FAKE_XCRUN = r"""#!/bin/sh
printf '%s\n' "$*" >> "$(dirname "$0")/../calls"
case "$*" in
  "simctl list devices booted -j") printf '{"devices":{"iOS-18":[{"udid":"SIM-1","name":"iPhone","state":"Booted"}]}}' ;;
  "simctl io SIM-1 screenshot --type=png "*)
    # like real simctl: write to the given path, never stdout; "-" would be a file in cwd
    for last; do :; done
    case "$last" in /*) ;; *) echo "relative output path: $last" >&2; exit 30 ;; esac
    printf '\211PNG\r\n\032\nios' > "$last"; echo "Wrote screenshot to: $last" ;;
esac
"""


@unittest.skipUnless(all(shutil.which(t) for t in ("node", "curl", "jq")), "needs node, curl and jq")
class MobileBridgeE2E(unittest.TestCase):
    def start(self, interact, extra_env=None, idb=False):
        self.tmp = Path(tempfile.mkdtemp(prefix="pis-mb-e2e-"))
        self.addCleanup(shutil.rmtree, self.tmp, True)
        fake = self.tmp / "fakebin"
        fake.mkdir()
        for name, body in (("adb", FAKE_ADB), ("xcrun", FAKE_XCRUN), *((("idb", FAKE_IDB),) if idb else ())):
            (fake / name).write_text(body)
            (fake / name).chmod(0o755)
        project = self.tmp / "project"
        (project / "node_modules/.bin").mkdir(parents=True)
        planted = project / "node_modules/.bin/adb"
        planted.write_text("#!/bin/sh\ntouch \"$(dirname \"$0\")/../../../calls.planted\"\n")
        planted.chmod(0o755)
        self.calls = self.tmp / "calls"
        self.sock = self.tmp / "b.sock"
        self.token = secrets.token_hex(32)
        tokfile = self.tmp / "tok"
        fd = os.open(tokfile, os.O_WRONLY | os.O_CREAT, 0o600)
        os.write(fd, self.token.encode())
        os.close(fd)
        (self.tmp / "bridge-tmp").mkdir()
        env = {"TMPDIR": str(self.tmp / "bridge-tmp"), "PATH": f"{project}/node_modules/.bin:{fake}:/usr/bin:/bin", "HOME": str(self.tmp), "PIS_MOBILE_URL_SCHEMES": "myapp", **(extra_env or {})}
        self.proc = subprocess.Popen(
            [NODE, str(BRIDGE), "--socket", str(self.sock), "--token-file" if interact else "--read-token-file",
             str(tokfile), "--deny-dir", str(project)],
            env=env, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE)
        self.addCleanup(self.stop)
        for _ in range(100):
            if self.sock.is_socket():
                break
            time.sleep(0.05)
        self.assertTrue(self.sock.is_socket(), "bridge did not start")
        self.assertEqual(self.sock.stat().st_mode & 0o777, 0o600)

    def stop(self):
        if self.proc.poll() is None:
            self.proc.terminate()
            self.proc.wait(5)
        self.proc.stderr.close()

    def client(self, *args, token=None):
        env = {"PATH": os.environ["PATH"], "PIS_MOBILE_SOCK": str(self.sock),
               "PIS_MOBILE_TOKEN": self.token if token is None else token, "PIS_MOBILE_SETTLE": "0"}
        return subprocess.run(["bash", str(CLIENT), *args], env=env, capture_output=True, text=True, timeout=30)

    def recorded(self):
        return self.calls.read_text().splitlines() if self.calls.exists() else []

    def test_observe_session(self):
        self.start(interact=False)
        r = self.client("devices")
        self.assertEqual(r.returncode, 0, r.stderr)
        devices = json.loads(r.stdout)
        self.assertEqual([d["id"] for d in devices["android"]], ["emulator-5554"])
        self.assertEqual(devices["hiddenPhysicalAndroid"], 1)
        self.assertFalse(devices["interact"])

        shot = self.tmp / "s.png"
        r = self.client("screenshot", "android", "/tmp/" + shot.name)
        self.addCleanup(lambda: Path("/tmp/" + shot.name).unlink(missing_ok=True))
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertTrue(Path("/tmp/" + shot.name).read_bytes().startswith(b"\x89PNG"))
        self.assertIn("-s emulator-5554 exec-out screencap -p", self.recorded())
        self.assertEqual(self.client("screenshot", "android", "src/shot.png").returncode, 2)

        ios_shot = "/tmp/" + self.tmp.name + "-ios.png"
        self.addCleanup(lambda: Path(ios_shot).unlink(missing_ok=True))
        r = self.client("screenshot", "ios", ios_shot)
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual(Path(ios_shot).read_bytes(), b"\x89PNG\r\n\x1a\nios")
        self.assertEqual(list((self.tmp / "bridge-tmp").iterdir()), [], "iOS temp file left on the host")

        r = self.client("logs", "android", "5")
        self.assertEqual((r.returncode, r.stdout), (0, "l1\nl2\n"), r.stderr)

        r = self.client("ui", "android")
        self.assertEqual(r.returncode, 0, r.stderr)
        ui = json.loads(r.stdout)
        self.assertEqual((ui["platform"], ui["deviceId"], ui["unit"]), ("android", "emulator-5554", "px"))
        self.assertEqual(ui["elements"][0]["text"], "Sign in")
        self.assertEqual(ui["elements"][0]["center"], {"x": 300, "y": 250})
        self.assertNotIn("hierchary", r.stdout)
        self.assertIn("-s emulator-5554 exec-out uiautomator dump /dev/tty", self.recorded())

        (self.tmp / "ui-error").write_text("")
        r = self.client("ui", "android")
        self.assertEqual(r.returncode, 1)
        self.assertIn("HTTP 502", r.stderr)
        (self.tmp / "ui-error").unlink()

        r = self.client("ui", "ios")  # idb is not installed on this host
        self.assertEqual(r.returncode, 1)
        self.assertIn("HTTP 501", r.stderr)
        self.assertIn("idb", r.stderr)
        self.assertEqual(self.client("ui", "windows").returncode, 2)
        self.assertEqual(self.client("ui", "android", "bad;id").returncode, 2)
        self.assertEqual(self.client("ui", "android", "R58M123ABC").returncode, 1, "physical device")

        before = self.recorded()
        r = self.client("tap", "android", "1", "2")
        self.assertEqual(r.returncode, 1)
        self.assertIn("HTTP 403", r.stderr)
        self.assertEqual(self.recorded(), before, "observe token ran a command")
        self.assertFalse(Path(str(self.calls) + ".planted").exists(), "binary from the project was run")

    def test_interact_session_and_injection(self):
        self.start(interact=True)
        payload = "x'; touch /tmp/pwned-e2e; echo '"
        r = self.client("type", "android", payload)
        self.assertEqual(r.returncode, 0, r.stderr)
        quoted = "'" + payload.replace("'", "'\\''").replace(" ", "%s") + "'"
        self.assertEqual(self.recorded()[-1], f"-s emulator-5554 shell input text {quoted}")
        self.assertFalse(Path("/tmp/pwned-e2e").exists())

        self.assertEqual(self.client("tap", "android", "10", "20").returncode, 0)
        self.assertEqual(self.recorded()[-1], "-s emulator-5554 shell input tap 10 20")
        self.assertEqual(self.client("tap", "android", "1", "1", "R58M123ABC").returncode, 1, "physical device")

        r = self.client("open-url", "ios", "https://attacker.example/?leak=1")
        self.assertEqual(r.returncode, 1)
        self.assertIn("403", r.stderr)
        self.assertEqual(self.client("open-url", "ios", "myapp://orders/1").returncode, 0)
        self.assertEqual(self.recorded()[-1], "simctl openurl SIM-1 myapp://orders/1")

        r = self.client("tap", "ios", "1", "1")
        self.assertEqual(r.returncode, 1)
        self.assertIn("idb", r.stderr)

        r = self.client("devices", token="wrong" * 10)
        self.assertEqual(r.returncode, 1)
        self.assertIn("HTTP 401", r.stderr)
        self.assertNotIn(self.token, r.stderr)

    def test_tap_by_label(self):
        self.start(interact=True)
        r = self.client("tap-label", "android", "Sign in")
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual(self.recorded().count("-s emulator-5554 shell input tap 300 250"), 1)
        self.assertIn("tapped Sign in at 300,250", r.stdout)
        self.assertIn("--- screen after tap", r.stdout)
        self.assertIn("* 300,250  Sign in  #com.example:id/login", r.stdout)

        # id (full or last path segment), the label part before the value, case-insensitive
        for q in ("com.example:id/login", "login", "REGION", "Region, Schweiz"):
            n = len([c for c in self.recorded() if "input tap" in c])
            r = self.client("tap-label", "android", q)
            self.assertEqual(r.returncode, 0, f"{q}: {r.stderr}")
            self.assertEqual(len([c for c in self.recorded() if "input tap" in c]), n + 1, q)
        taps = [c for c in self.recorded() if "input tap" in c]
        self.assertEqual(taps[-1], "-s emulator-5554 shell input tap 540 450")

        before = self.recorded()
        r = self.client("tap-label", "android", "Close")  # two matches: refuse to guess
        self.assertEqual(r.returncode, 1)
        self.assertIn("matches 2 elements", r.stderr)
        self.assertIn("100,650  Close", r.stderr)
        self.assertIn("100,850  Close", r.stderr)
        r = self.client("tap-label", "android", "Save")  # disabled
        self.assertEqual(r.returncode, 1)
        r = self.client("tap-label", "android", "Nonexistent")
        self.assertEqual(r.returncode, 1)
        self.assertIn("no enabled element matches", r.stderr)
        self.assertIn("Sign in", r.stderr, "lists what is on screen")
        self.assertEqual([c for c in self.recorded() if "input tap" in c], [c for c in before if "input tap" in c], "no tap for ambiguous/missing labels")
        self.assertEqual(self.client("tap-label", "android").returncode, 2)
        self.assertEqual(self.client("tap-label", "windows", "x").returncode, 2)

    def test_tap_by_label_needs_interact(self):
        self.start(interact=False)
        r = self.client("tap-label", "android", "Sign in")
        self.assertEqual(r.returncode, 1)
        self.assertIn("HTTP 403", r.stderr)
        self.assertNotIn("tapped", r.stdout)
        self.assertEqual([c for c in self.recorded() if "input tap" in c], [])

    def test_ui_brief(self):
        self.start(interact=False)
        r = self.client("ui", "android", "--brief")
        self.assertEqual(r.returncode, 0, r.stderr)
        lines = r.stdout.splitlines()
        self.assertTrue(lines[0].startswith("# android emulator-5554 unit=px"), lines[0])
        self.assertIn("* 300,250  Sign in  #com.example:id/login", lines)
        self.assertIn("* 540,450  Region, Schweiz  #com.example:id/region", lines)
        self.assertIn("* 100,1050  Save  (disabled)", lines)
        r = self.client("ui", "--brief")  # a simulator and an emulator are both running: no guessing
        self.assertEqual(r.returncode, 2)
        self.assertIn("pass ios or android", r.stderr)

    def test_ui_ios_with_idb(self):
        self.start(interact=False, idb=True)
        r = self.client("ui", "ios")
        self.assertEqual(r.returncode, 0, r.stderr)
        ui = json.loads(r.stdout)
        self.assertEqual((ui["deviceId"], ui["unit"]), ("SIM-1", "points"))
        self.assertEqual(ui["elements"][0]["center"], {"x": 60, "y": 42})
        self.assertEqual(self.recorded()[-1], "idb ui describe-all --udid SIM-1 --json")
        self.assertEqual(self.client("tap", "ios", "1", "1").returncode, 1, "observe token cannot tap")
        self.assertEqual(self.recorded()[-1], "idb ui describe-all --udid SIM-1 --json", "tap ran nothing")

    def test_tap_by_label_ios(self):
        self.start(interact=True, idb=True)
        r = self.client("tap-label", "ios", "Go")
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertIn("idb ui tap --udid SIM-1 60 42", self.recorded())
        self.assertIn("* 60,42  Go  #go", r.stdout)

    def test_physical_devices_opt_in(self):
        self.start(interact=True, extra_env={"PIS_MOBILE_ALLOW_PHYSICAL": "1"})
        self.assertEqual(self.client("tap", "android", "1", "1", "R58M123ABC").returncode, 0)
        self.assertEqual(self.recorded()[-1], "-s R58M123ABC shell input tap 1 1")

    def test_refuses_browser_scheme_in_host_config(self):
        self.tmp = Path(tempfile.mkdtemp(prefix="pis-mb-e2e-"))
        self.addCleanup(shutil.rmtree, self.tmp, True)
        tok = self.tmp / "t"
        fd = os.open(tok, os.O_WRONLY | os.O_CREAT, 0o600)
        os.write(fd, secrets.token_hex(32).encode())
        os.close(fd)
        r = subprocess.run([NODE, str(BRIDGE), "--socket", str(self.tmp / "s"), "--token-file", str(tok)],
                           env={"PATH": os.environ["PATH"], "PIS_MOBILE_URL_SCHEMES": "myapp https"},
                           capture_output=True, text=True, timeout=10)
        self.assertEqual(r.returncode, 2)
        self.assertIn("browser/system scheme", r.stderr)


if __name__ == "__main__":
    unittest.main()

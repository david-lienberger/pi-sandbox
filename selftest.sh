#!/usr/bin/env bash
# Verifies the sandbox behaves as intended. Run after setup and after changes.
set -uo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
# shellcheck source=config.sh
. "$HERE/config.sh"
pis_require_podman
pis_ensure_proxy

# Under $HOME on purpose: on macOS, podman machine only shares /Users, not $TMPDIR.
mkdir -p "$PIS_STATE"
TMP_PROJECT="$(mktemp -d "$PIS_STATE/selftest.XXXXXX")"
TMP_PLANS="$(mktemp -d "$PIS_STATE/selftest-plans.XXXXXX")"
trap 'rm -rf "$TMP_PROJECT" "$TMP_PLANS"' EXIT
fail=0

git -C "$TMP_PROJECT" init -q
git -C "$TMP_PROJECT" -c user.email=selftest@pis -c user.name=selftest commit -q --allow-empty -m init

run_in_sandbox() {
  podman run --rm \
    --userns=keep-id:uid=1000,gid=1000 \
    --cap-drop=all --security-opt no-new-privileges --security-opt label=disable \
    --network "$PIS_NETWORK" \
    -e "HTTPS_PROXY=$PIS_PROXY_URL" -e "HTTP_PROXY=$PIS_PROXY_URL" \
    -v "$TMP_PROJECT:$TMP_PROJECT" -w "$TMP_PROJECT" \
    --entrypoint "$1" "$PIS_IMAGE" "${@:2}"
}

# Like run_in_sandbox, but mounts the project and /plans the way `pis --plan`
# (mode: plan-ro, plan-overlay) or `pis --implement` (mode: implement) would.
run_in_sandbox_mode() {
  local mode="$1"; shift
  local mount_args=(-e GIT_OPTIONAL_LOCKS=0)
  case "$mode" in
    plan-ro) mount_args+=(-v "$TMP_PROJECT:$TMP_PROJECT:ro" -v "$TMP_PLANS:/plans") ;;
    plan-overlay) mount_args+=(-v "$TMP_PROJECT:$TMP_PROJECT:O" -v "$TMP_PLANS:/plans") ;;
    implement) mount_args+=(-v "$TMP_PROJECT:$TMP_PROJECT" -v "$TMP_PLANS:/plans:ro") ;;
    *) echo "run_in_sandbox_mode: unknown mode $mode" >&2; return 1 ;;
  esac
  podman run --rm \
    --userns=keep-id:uid=1000,gid=1000 \
    --cap-drop=all --security-opt no-new-privileges --security-opt label=disable \
    --network "$PIS_NETWORK" \
    -e "HTTPS_PROXY=$PIS_PROXY_URL" -e "HTTP_PROXY=$PIS_PROXY_URL" \
    "${mount_args[@]}" -w "$TMP_PROJECT" \
    --entrypoint "$1" "$PIS_IMAGE" "${@:2}"
}

check() { # name, expected (ok|fail), command...
  local name="$1" expected="$2"; shift 2
  if "$@" >/dev/null 2>&1; then result=ok; else result=fail; fi
  if [ "$result" = "$expected" ]; then
    printf 'PASS  %s\n' "$name"
  else
    printf 'FAIL  %s (expected %s, got %s)\n' "$name" "$expected" "$result"; fail=1
  fi
}

node_fetch='const r = await fetch(process.argv[1], {signal: AbortSignal.timeout(10000)}); if (r.status >= 500) process.exit(1);'

check "node fetch to allowlisted api.github.com via proxy"  ok   run_in_sandbox node --input-type=module -e "$node_fetch" -- https://api.github.com
check "node fetch to non-allowlisted example.com is denied" fail run_in_sandbox node --input-type=module -e "$node_fetch" -- https://example.com
check "curl via proxy to allowlisted registry.npmjs.org"  ok   run_in_sandbox curl -sSf --max-time 15 https://registry.npmjs.org/@earendil-works/pi-coding-agent
check "curl bypassing the proxy has no route"               fail run_in_sandbox curl -sS --noproxy '*' --max-time 8 https://api.github.com
check "curl via proxy to non-allowlisted host is denied"    fail run_in_sandbox curl -sSf --max-time 8 https://example.com
check "host home directory is not visible"                  fail run_in_sandbox test -e "$HOME/.ssh"
check "pi is installed"                                     ok   run_in_sandbox pi --version
if run_in_sandbox command -v go >/dev/null 2>&1; then
  check "Go is installed"                                     ok   run_in_sandbox go version
  check "Go builds and tests offline (including race detector)" ok run_in_sandbox sh -ec '
    project=$(mktemp -d)
    trap '\''rm -rf "$project"'\'' EXIT
    cd "$project"
    go mod init sandbox.test/hello
    printf '\''package main\nfunc main() {}\n'\'' > main.go
    printf '\''package main\nimport "testing"\nfunc TestMain(t *testing.T) { main() }\n'\'' > main_test.go
    GOPROXY=off go build ./...
    GOPROXY=off go test -race ./...
  '
  check "Go module download and checksum verification via proxy" ok run_in_sandbox sh -ec '
    project=$(mktemp -d)
    trap '\''rm -rf "$project"'\'' EXIT
    cd "$project"
    go mod init sandbox.test/download
    go mod download rsc.io/quote@v1.5.2
  '
else
  printf 'SKIP  Go is not installed (INSTALL_GO=false)\n'
fi

check "gh guard delegates --version" ok run_in_sandbox gh --version
for action in create edit delete close reopen comment lock unlock transfer; do
  # --help exercises delegation without credentials or GitHub side effects.
  check "gh guard allows issue $action" ok run_in_sandbox gh issue "$action" --help
done
for command in 'repo create sandbox-test' 'repo delete owner/repo --yes' \
  'pr merge 1' 'api user/repos -X POST' 'alias set unsafe !sh' 'extension list'; do
  # Check the guard's specific exit code, not an auth/network failure. These
  # commands must be rejected before the real CLI can perform any request.
  check "gh guard blocks: $command" ok run_in_sandbox bash -c \
    'gh "$@"; code=$?; test "$code" -eq 126' gh $command
done
check "gh guard cannot be overwritten by sandbox user" fail run_in_sandbox test -w /usr/local/bin/gh

run_in_sandbox touch "$TMP_PROJECT/owned-by-me" >/dev/null 2>&1
if [ "$(stat -c %u "$TMP_PROJECT/owned-by-me" 2>/dev/null || stat -f %u "$TMP_PROJECT/owned-by-me")" = "$(id -u)" ]; then
  echo "PASS  files written in the project are owned by you"
else
  echo "FAIL  files written in the project are not owned by you"; fail=1
fi

check "plan mount (ro): write inside project fails"      fail run_in_sandbox_mode plan-ro touch "$TMP_PROJECT/plan-write"
check "plan mount (ro): shell redirect inside project fails" fail run_in_sandbox_mode plan-ro sh -c "echo x > $TMP_PROJECT/plan-redirect"
check "plan mount (ro): write to /plans succeeds"         ok   run_in_sandbox_mode plan-ro touch /plans/ok
check "plan mount (ro): git status on project succeeds"   ok   run_in_sandbox_mode plan-ro git -C "$TMP_PROJECT" status

# Generate real document fixtures in the writable setup mount, then inspect them
# through the read-only plan mount. No downloads or extra fixture dependencies.
check "document fixtures: Python parsing libraries are installed" ok run_in_sandbox python3 -c '
from pathlib import Path
from PyPDF2 import PdfReader
from docx import Document
from openpyxl import Workbook

text = "Plan mode document inspection"
stream = f"BT /F1 12 Tf 72 720 Td ({text}) Tj ET\n".encode("ascii")
objects = [
    b"<< /Type /Catalog /Pages 2 0 R >>",
    b"<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    b"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] "
    b"/Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>",
    b"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    f"<< /Length {len(stream)} >>\nstream\n".encode("ascii") + stream + b"endstream",
]
pdf = bytearray(b"%PDF-1.4\n")
offsets = [0]
for number, obj in enumerate(objects, 1):
    offsets.append(len(pdf))
    pdf.extend(f"{number} 0 obj\n".encode("ascii") + obj + b"\nendobj\n")
xref = len(pdf)
pdf.extend(f"xref\n0 {len(offsets)}\n0000000000 65535 f \n".encode("ascii"))
for offset in offsets[1:]:
    pdf.extend(f"{offset:010d} 00000 n \n".encode("ascii"))
pdf.extend(f"trailer\n<< /Size {len(offsets)} /Root 1 0 R >>\nstartxref\n{xref}\n%%EOF\n".encode("ascii"))
Path("inspection.pdf").write_bytes(pdf)
doc = Document()
doc.add_paragraph(text)
doc.save("inspection.docx")
book = Workbook()
book.active["A1"] = text
book.save("inspection.xlsx")
'
DOCUMENT_CHECKSUM="$(cksum "$TMP_PROJECT/inspection.pdf")"
check "plan documents: Python reads PDF, DOCX and XLSX" ok run_in_sandbox_mode plan-ro python3 -c '
from PyPDF2 import PdfReader
from docx import Document
from openpyxl import load_workbook
text = "Plan mode document inspection"
assert text in PdfReader("inspection.pdf").pages[0].extract_text()
assert Document("inspection.docx").paragraphs[0].text == text
book = load_workbook("inspection.xlsx", read_only=True, data_only=True)
assert book.active["A1"].value == text
book.close()
'
check "plan documents: pdfinfo reads metadata" ok run_in_sandbox_mode plan-ro pdfinfo inspection.pdf
check "plan documents: PDF text extraction to stdout" ok run_in_sandbox_mode plan-ro python3 -c '
import subprocess
text = subprocess.check_output(["pdftotext", "-layout", "-f", "1", "-l", "1", "inspection.pdf", "-"], text=True)
assert "Plan mode document inspection" in text
'
check "plan documents: text and page images can be written to /tmp" ok run_in_sandbox_mode plan-ro python3 -c '
from pathlib import Path
import subprocess
import tempfile
with tempfile.TemporaryDirectory(prefix="pis-docs-", dir="/tmp") as scratch:
    output = Path(scratch)
    subprocess.run(["pdftotext", "-layout", "inspection.pdf", str(output / "text.txt")], check=True)
    assert "Plan mode document inspection" in (output / "text.txt").read_text()
    subprocess.run(["pdftoppm", "-f", "1", "-l", "1", "-scale-to", "400", "-png", "-singlefile", "inspection.pdf", str(output / "page")], check=True)
    assert (output / "page.png").read_bytes().startswith(b"\x89PNG\r\n\x1a\n")
'
check "plan documents: extraction beside source fails" fail run_in_sandbox_mode plan-ro pdftotext inspection.pdf inspection.txt
check "plan documents: source PDF remains unchanged" ok test "$DOCUMENT_CHECKSUM" = "$(cksum "$TMP_PROJECT/inspection.pdf")"

# The :O mount can succeed while writes inside it still fail (seen with
# --userns=keep-id on macOS podman machine/virtiofs: the overlay upper dir
# ends up owned by a uid the mapped user can't write to). Probe with an
# actual write, not just a successful mount, so that case is reported
# clearly instead of as a plain FAIL.
if run_in_sandbox_mode plan-overlay touch "$TMP_PROJECT/overlay-write" >/dev/null 2>&1; then
  echo "PASS  plan mount (overlay): write inside project succeeds"
  if [ -e "$TMP_PROJECT/overlay-write" ]; then
    echo "FAIL  plan mount (overlay): write leaked to the host"; fail=1
  else
    echo "PASS  plan mount (overlay): write did not leak to the host"
  fi
else
  echo "SKIP  plan mount (overlay): not usable on this host (writes failed under :O + --userns=keep-id); use PIS_PLAN_MOUNT=ro"
fi

check "implement mount: write to /plans (ro) fails"       fail run_in_sandbox_mode implement touch /plans/implement-write
check "implement mount: write inside project succeeds"    ok   run_in_sandbox_mode implement touch "$TMP_PROJECT/implement-write"

if [ -f "$HERE/local/selftest.sh" ]; then
  # shellcheck source=/dev/null
  . "$HERE/local/selftest.sh"
fi

echo
if [ "$fail" = 0 ]; then echo "All checks passed."; else echo "Some checks failed."; fi
if podman logs --tail 50 "$PIS_PROXY_NAME" 2>/dev/null | grep -q 'TCP_TUNNEL/503'; then
  echo "Hint: TCP_TUNNEL/503 means the proxy allowed the request but could not resolve or reach"
  echo "      the host. Check $PIS_STATE/squid-dns.conf, or set PIS_DNS and run ./setup.sh --reload-proxy"
fi
echo "Proxy decisions: podman logs --tail 20 $PIS_PROXY_NAME"
exit "$fail"

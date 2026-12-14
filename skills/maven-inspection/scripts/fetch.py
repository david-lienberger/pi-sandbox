#!/usr/bin/env python3
"""Fetch one exact-release Maven JAR without evaluating the project's POM."""

import argparse
import os
from pathlib import Path
import re
import shutil
import subprocess
import tempfile
import zipfile

MIRROR = os.environ.get("PIS_MVN_MIRROR", "https://repo.maven.apache.org/maven2").rstrip("/")


def artifact_path(coordinates, binary=False):
    parts = coordinates.split(":")
    if len(parts) != 3:
        raise ValueError("expected groupId:artifactId:version")
    group, artifact, version = parts
    if not re.fullmatch(r"[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*", group):
        raise ValueError("invalid groupId")
    for value in (artifact, version):
        if not re.fullmatch(r"[A-Za-z0-9_][A-Za-z0-9_.+-]*", value):
            raise ValueError("invalid artifactId or version")
    if version.endswith("-SNAPSHOT") or version.upper() in ("LATEST", "RELEASE"):
        raise ValueError("use an exact release version; snapshot metadata is not resolved")
    classifier = "" if binary else "-sources"
    return f"{group.replace('.', '/')}/{artifact}/{version}/{artifact}-{version}{classifier}.jar"


def fetch(coordinates, binary=False):
    relative = artifact_path(coordinates, binary)
    scratch = Path(tempfile.mkdtemp(prefix="pis-maven-", dir="/tmp"))
    target = scratch / relative.rsplit("/", 1)[1]
    try:
        # curl uses the sandbox's HTTPS_PROXY. Do not load host Maven credentials,
        # evaluate a project POM, or silently retry against another repository.
        subprocess.run([
            "curl", "--fail", "--silent", "--show-error", "--location",
            "--connect-timeout", "15", "--max-time", "120",
            "--proto", "=https", "--proto-redir", "=https",
            "--output", str(target), f"{MIRROR}/{relative}",
        ], check=True)
        with zipfile.ZipFile(target) as jar:
            if not jar.namelist():
                raise ValueError("download is an empty JAR")
        return target
    except BaseException:
        shutil.rmtree(scratch)
        raise


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("coordinates", help="groupId:artifactId:version (exact release)")
    parser.add_argument("--binary", action="store_true", help="fetch bytecode instead of sources")
    args = parser.parse_args()
    try:
        print(fetch(args.coordinates, args.binary))
    except (ValueError, OSError, subprocess.CalledProcessError, zipfile.BadZipFile) as error:
        parser.exit(1, f"maven-inspection: {error}\n")


if __name__ == "__main__":
    main()

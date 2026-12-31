#!/usr/bin/env python3
"""Create a standalone RuleLoom native input crate."""

import argparse
from pathlib import Path
import re
import shutil
import subprocess


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("repository", help="GitHub owner/repository (lowercase kebab-case repository name)")
    parser.add_argument("directory", type=Path, help="new directory to create")
    args = parser.parse_args()
    if not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9-]*/[a-z][a-z0-9]*(?:-[a-z0-9]+)*", args.repository):
        parser.error("expected owner/lowercase-kebab-case-plugin")
    if args.directory.exists():
        parser.error("destination already exists")
    if not shutil.which("cargo"):
        parser.error("cargo must be on PATH")

    tools = Path(__file__).resolve().parent
    name = args.repository.split("/")[1]
    if len(name) > 128:
        parser.error("plugin name must be at most 128 characters")
    shutil.copytree(tools / "native-plugin-template", args.directory)
    for template in args.directory.rglob("*"):
        if template.is_file():
            template.write_text(template.read_text().replace("@NAME@", name).replace("@CRATE@", name.replace("-", "_")))
    abi = tools.parent / "rust-backend" / "native-input-abi"
    shutil.copytree(abi, args.directory / "vendor" / "ruleloom-native-input-abi")
    (args.directory / ".gitignore").write_text("/target/\n")
    subprocess.run(
        ["cargo", "run", "--features", "metadata", "--bin", "plugin-metadata", "--", args.repository],
        cwd=args.directory,
        check=True,
    )


if __name__ == "__main__":
    main()

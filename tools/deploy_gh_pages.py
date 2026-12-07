#!/usr/bin/env python3
"""Build artifact publisher to origin/gh-pages."""
import os
import shutil
import subprocess
import tempfile

REPO_URL = "https://github.com/VVVVVenxo/VVVVVenxo.github.io.git"


def main():
    head_sha = subprocess.check_output(["git", "rev-parse", "--short", "HEAD"], text=True).strip()
    tmpdir = tempfile.mkdtemp(prefix="gh_pages_deploy_")
    try:
        subprocess.run(["git", "init", "-b", "gh-pages"], cwd=tmpdir, check=True)
        subprocess.run(["git", "remote", "add", "origin", REPO_URL], cwd=tmpdir, check=True)
        for item in os.listdir("public"):
            src = os.path.join("public", item)
            dst = os.path.join(tmpdir, item)
            if os.path.isdir(src):
                shutil.copytree(src, dst)
            else:
                shutil.copy2(src, dst)
        open(os.path.join(tmpdir, ".nojekyll"), "w").close()
        subprocess.run(["git", "add", "-A"], cwd=tmpdir, check=True)
        subprocess.run(["git", "commit", "-m", f"deploy: {head_sha}"], cwd=tmpdir, check=True)
        subprocess.run(["git", "push", "-f", "origin", "gh-pages"], cwd=tmpdir, check=True)
        print(f"Successfully deployed {head_sha} to origin/gh-pages!")
    finally:
        shutil.rmtree(tmpdir, ignore_errors=True)


if __name__ == "__main__":
    main()

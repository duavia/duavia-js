import shutil
import subprocess

templates = ("nginx.conf",)


def server_command(paths, web, home):
    node = shutil.which("node", path=paths)
    if not node:
        raise RuntimeError("Node.js ≥ 22.13")
    version = subprocess.check_output([node, "-p", "process.versions.node"], text=True).strip()
    if tuple(map(int, version.split(".")[:2])) < (22, 13):
        raise RuntimeError("Node.js ≥ 22.13")
    return [node, str(web / "server.mjs")]

#!/usr/bin/env python3
"""Benchmark seek2mp4's portable CPU backend on a Google Colab runtime (or any Linux VM).

With colab-cli (https://github.com/googlecolab/google-colab-cli), from a clone of seek2mp4:

    colab run --timeout 0 scripts/colab-bench.py              # CPU runtime
    colab run --timeout 0 --gpu T4 scripts/colab-bench.py     # T4 runtime (NVENC through ffmpeg)

The script installs what is missing (Node.js 22, ffmpeg, Chromium's system libraries,
Playwright's Chromium for the baseline), clones seek2mp4, runs `seek2mp4 setup --json`, then times
seek2mp4 against Playwright screenshots piped into ffmpeg on the same machine. It prints progress
while it works and ends with one JSON object between the lines BEGIN-RESULT and END-RESULT.

Options:
    --ref <git ref>     seek2mp4 branch, tag or commit to test (default: main)
    --repo <path>       use an existing checkout instead of cloning (it is built with npm ci + tsc)
    --runs <n>          timed runs per case (default: 3)
    --quick             one run per case and shorter clips, for a smoke test
    --no-install        do not touch the system (no apt-get, no Node.js download)
    --no-baseline       skip the Playwright baseline
"""

import argparse
import hashlib
import json
import os
import platform
import re
import shutil
import subprocess
import sys
import tarfile
import tempfile
import time
import urllib.request

REPO_URL = "https://github.com/TongDucThanhNam/seek2mp4.git"
PLAYWRIGHT_VERSION = "1.63.0"
NODE_MIN = (22, 12)
T0 = time.perf_counter()


def log(msg):
    print(f"[{time.perf_counter() - T0:7.1f}s] {msg}", flush=True)


def run(cmd, cwd=None, env=None, check=True, quiet=False):
    """Run a command, stream its output (keeps colab run's idle timer alive), return (code, text)."""
    log("$ " + " ".join(cmd))
    p = subprocess.Popen(cmd, cwd=cwd, env=env, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)
    lines, last = [], time.perf_counter()
    for line in p.stdout:
        lines.append(line)
        # Quiet commands still show a line every 10 s, so a watcher can tell they are alive.
        if not quiet or time.perf_counter() - last > 10:
            print("    " + line.rstrip()[:300], flush=True)
            last = time.perf_counter()
    code = p.wait()
    text = "".join(lines)
    if check and code != 0:
        if quiet:
            print(text[-4000:], flush=True)
        raise RuntimeError(f"command failed ({code}): {' '.join(cmd)}")
    return code, text


def sh(cmd):
    try:
        return subprocess.run(cmd, shell=True, capture_output=True, text=True, timeout=60).stdout.strip()
    except Exception as e:  # noqa: BLE001
        return f"error: {e}"


def machine_info():
    info = {
        "platform": platform.platform(),
        "nproc": os.cpu_count(),
        "cpu_model": sh("grep -m1 'model name' /proc/cpuinfo | cut -d: -f2").strip(),
        "threads_per_core": sh("lscpu | awk -F: '/Thread\\(s\\) per core/{print $2}'").strip(),
        "mem_gb": round(os.sysconf("SC_PAGE_SIZE") * os.sysconf("SC_PHYS_PAGES") / 2**30, 1),
        "gpu": sh("nvidia-smi --query-gpu=name,driver_version --format=csv,noheader 2>/dev/null") or None,
        "nvidiactl": os.path.exists("/dev/nvidiactl"),
        "colab": os.path.isdir("/content") and "COLAB_RELEASE_TAG" in os.environ,
        "colab_release": os.environ.get("COLAB_RELEASE_TAG"),
    }
    return info


def node_version(node="node"):
    out = sh(f"{node} -v 2>/dev/null")
    m = re.match(r"v(\d+)\.(\d+)", out)
    return (int(m.group(1)), int(m.group(2))) if m else None


def install_node():
    """Download the latest Node.js 22 for linux-x64 from nodejs.org, check its SHA-256, put it on PATH."""
    v = node_version()
    if v and v >= NODE_MIN:
        log(f"Node.js {v[0]}.{v[1]} already present")
        return
    arch = {"x86_64": "x64", "aarch64": "arm64"}.get(platform.machine(), "x64")
    base = "https://nodejs.org/dist/latest-v22.x/"
    sums = urllib.request.urlopen(base + "SHASUMS256.txt", timeout=60).read().decode()
    line = next(l for l in sums.splitlines() if l.endswith(f"-linux-{arch}.tar.xz"))
    digest, name = line.split()
    log(f"Downloading {name}")
    dst = os.path.join(tempfile.gettempdir(), name)
    urllib.request.urlretrieve(base + name, dst)
    h = hashlib.sha256(open(dst, "rb").read()).hexdigest()
    if h != digest:
        raise RuntimeError(f"Node.js download checksum mismatch: {h} != {digest}")
    root = "/usr/local/lib/node22"
    shutil.rmtree(root, ignore_errors=True)
    with tarfile.open(dst) as t:
        t.extractall("/usr/local/lib")
    os.rename(os.path.join("/usr/local/lib", name[: -len(".tar.xz")]), root)
    os.environ["PATH"] = f"{root}/bin:" + os.environ["PATH"]
    log(f"Node.js {node_version()} installed in {root}")


def apt_has(pkg):
    return subprocess.run(["apt-cache", "show", pkg], capture_output=True).returncode == 0


def install_system_packages():
    if not shutil.which("apt-get"):
        log("No apt-get: skipping system packages")
        return
    run(["apt-get", "update", "-qq"], quiet=True)
    pkgs = ["ffmpeg", "libnss3", "libgbm1", "libxkbcommon0", "libdrm2", "git", "xz-utils"]
    for modern, old in (("libgtk-3-0t64", "libgtk-3-0"), ("libasound2t64", "libasound2")):
        pkgs.append(modern if apt_has(modern) else old)
    run(["apt-get", "install", "-y", "-qq", "--no-install-recommends", *pkgs],
        env={**os.environ, "DEBIAN_FRONTEND": "noninteractive"}, quiet=True)


def prepare_repo(args, work):
    if args.repo:
        repo = os.path.abspath(args.repo)
    else:
        repo = os.path.join(work, "seek2mp4")
        shutil.rmtree(repo, ignore_errors=True)
        run(["git", "clone", "--depth", "1", "--branch", args.ref, REPO_URL, repo], quiet=True)
    run(["npm", "ci", "--no-audit", "--no-fund"], cwd=repo, quiet=True)
    run(["npx", "tsc"], cwd=repo, quiet=True)
    commit = sh(f"git -C {repo} rev-parse --short HEAD")
    log(f"seek2mp4 at {commit}")
    return repo, commit


def prepare_playwright(repo):
    run(["npm", "install", "--no-save", "--no-audit", "--no-fund", f"playwright@{PLAYWRIGHT_VERSION}"], cwd=repo, quiet=True)
    pre = os.environ.get("PLAYWRIGHT_BROWSERS_PATH")
    if pre and os.path.isdir(pre) and os.listdir(pre):
        log(f"Using the browsers already in {pre}")
        return
    cmd = ["npx", "playwright", "install", "chromium"]
    if os.geteuid() == 0 and shutil.which("apt-get"):
        cmd.insert(3, "--with-deps")
    run(cmd, cwd=repo, quiet=True)


def md5(path):
    return hashlib.md5(open(path, "rb").read()).hexdigest()


def timed(cmd, cwd, out):
    if os.path.exists(out):
        os.remove(out)
    t = time.perf_counter()
    code, text = run(cmd, cwd=cwd, check=False)
    wall = time.perf_counter() - t
    if code != 0 or not os.path.exists(out):
        raise RuntimeError(f"run failed ({code}):\n{text[-3000:]}")
    return wall, text


def seek2mp4_case(repo, out_dir, name, duration, runs, extra):
    out = os.path.join(out_dir, f"{name}.mp4")
    cmd = ["node", "dist/cli.js", "render", "examples/dom-motion.html", "-o", out,
           "--width", "1080", "--height", "1920", "--fps", "60", "--duration", str(duration), *extra]
    walls, hashes, summary = [], set(), ""
    for i in range(runs):
        wall, text = timed(cmd, repo, out)
        walls.append(round(wall, 2))
        hashes.add(md5(out))
        m = re.search(r"Rendered .*", text)
        summary = m.group(0) if m else summary
        log(f"{name} run {i + 1}/{runs}: {wall:.2f} s  {summary}")
    return {"case": name, "tool": "seek2mp4", "duration": duration, "args": extra, "walls": walls,
            "mean": round(sum(walls) / len(walls), 2), "summary": summary,
            "byte_identical_across_runs": len(hashes) == 1, "mb": round(os.path.getsize(out) / 1e6, 2)}


def playwright_case(repo, out_dir, name, duration, runs, browsers, subframes):
    out = os.path.join(out_dir, f"{name}.mp4")
    cmd = ["node", "scripts/baseline-playwright.mjs", "--entry", "examples/dom-motion.html", "-o", out,
           "--duration", str(duration), "--browsers", str(browsers), "--encoder", "libx264", "--json"]
    if subframes > 1:
        cmd += ["--subframes", str(subframes)]
    walls = []
    for i in range(runs):
        wall, _ = timed(cmd, repo, out)
        walls.append(round(wall, 2))
        log(f"{name} run {i + 1}/{runs}: {wall:.2f} s")
    return {"case": name, "tool": "playwright", "duration": duration, "browsers": browsers,
            "subframes": subframes, "walls": walls, "mean": round(sum(walls) / len(walls), 2),
            "mb": round(os.path.getsize(out) / 1e6, 2)}


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--ref", default="main")
    ap.add_argument("--repo")
    ap.add_argument("--runs", type=int, default=3)
    ap.add_argument("--quick", action="store_true")
    ap.add_argument("--no-install", action="store_true")
    ap.add_argument("--no-baseline", action="store_true")
    # `colab exec -f` runs this inside the Jupyter kernel, whose sys.argv holds the kernel's own flags.
    argv = [] if "ipykernel" in sys.modules and not sys.argv[0].endswith(".py") else sys.argv[1:]
    args, _ = ap.parse_known_args(argv)
    runs = 1 if args.quick else args.runs
    long_s, blur_s = (2, 1) if args.quick else (6, 2)

    result = {"machine": machine_info(), "cases": [], "errors": []}
    log("Machine: " + json.dumps(result["machine"]))
    work = "/content/seek2mp4-bench" if os.path.isdir("/content") else tempfile.mkdtemp(prefix="seek2mp4-bench-")
    os.makedirs(work, exist_ok=True)
    out_dir = os.path.join(work, "out")
    os.makedirs(out_dir, exist_ok=True)

    try:
        if not args.no_install:
            install_system_packages()
            install_node()
        result["node"] = sh("node -v")
        result["ffmpeg"] = sh("ffmpeg -hide_banner -version | head -1")
        result["ffmpeg_nvenc_listed"] = "h264_nvenc" in sh("ffmpeg -hide_banner -encoders 2>/dev/null")
        repo, result["commit"] = prepare_repo(args, work)

        t = time.perf_counter()
        code, text = run(["node", "dist/cli.js", "setup", "--json"], cwd=repo, check=False)
        result["setup_seconds"] = round(time.perf_counter() - t, 1)
        js = text[text.find("{"): text.rfind("}") + 1]
        try:
            result["setup"] = json.loads(js)
        except ValueError:
            result["setup"] = {"raw": text[-3000:]}
        if code != 0:
            raise RuntimeError("seek2mp4 setup failed; see setup in the result")

        result["cases"].append(seek2mp4_case(repo, out_dir, "s2m-nblur", long_s, runs, []))
        auto = result["cases"][-1]["summary"]
        if "x264" not in auto:
            # A hardware encoder was picked: also time libx264 to see what the GPU encoder buys.
            result["cases"].append(seek2mp4_case(repo, out_dir, "s2m-nblur-x264", long_s, runs, ["--encoder", "x264"]))
        result["cases"].append(seek2mp4_case(repo, out_dir, "s2m-sub8", blur_s, runs, ["--subframes", "8"]))

        if not args.no_baseline:
            prepare_playwright(repo)
            browsers = max(2, min(6, 2 * (os.cpu_count() or 1)))
            result["cases"].append(playwright_case(repo, out_dir, "pw-nblur", long_s, runs, browsers, 1))
            result["cases"].append(playwright_case(repo, out_dir, "pw-sub8", blur_s, runs, browsers, 8))
            by = {c["case"]: c for c in result["cases"]}
            result["speedup_vs_playwright"] = {
                "no_blur": round(by["pw-nblur"]["mean"] / by["s2m-nblur"]["mean"], 2),
                "sub8": round(by["pw-sub8"]["mean"] / by["s2m-sub8"]["mean"], 2),
            }
            if "s2m-nblur-x264" in by:
                result["speedup_vs_playwright"]["no_blur_x264"] = round(by["pw-nblur"]["mean"] / by["s2m-nblur-x264"]["mean"], 2)
    except Exception as e:  # noqa: BLE001
        result["errors"].append(str(e))
        log(f"ERROR: {e}")

    result["total_seconds"] = round(time.perf_counter() - T0, 1)
    print("BEGIN-RESULT", flush=True)
    print(json.dumps(result, indent=1), flush=True)
    print("END-RESULT", flush=True)
    if result["errors"]:
        sys.exit(1)


if __name__ == "__main__":
    main()

import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { mkdirPrivate, writePrivate } from "./fs-private.js";
import { defaultHome } from "./home.js";
import { GIB, type LocalPlan, localInstallArtifacts, localRoot, readLocalPlan, runLocalProbe } from "./local-ai.js";
import type { LocalArtifact } from "./local-ai-catalog.js";
import { LOCAL_ESCHA_REQUIREMENTS } from "./local-ai-escha-lock.js";
import { localProcessInstance, localProcessIsGone } from "./local-ai-process.js";
import { LOCAL_ESCHA_LIBRARIES, LOCAL_GCC_ARTIFACTS, LOCAL_LINUX_LIBRARIES } from "./local-ai-toolchain-lock.js";
import { LOCAL_VLLM_REQUIREMENTS } from "./local-ai-vllm-lock.js";
import { isNumber, isString, untrustedField } from "./untrusted-value.js";

export const LLAMA_VERSION = "b13583";
// Upstream temporarily paused Ubuntu ROCm tarballs after b13468 (Dec 18, 2026);
// b13468 already includes Qwen4-35B-A3B, Mistral 5 Nano (NemoChonk), and Inkling 2 Mini.
export const LLAMA_ROCM_VERSION = "b13468";
export function llamaVersionForBackend(backend: string) {
  return backend === "rocm" ? LLAMA_ROCM_VERSION : LLAMA_VERSION;
}
export const VLLM_VERSION = "0.35.0";
const VLLM_INSTALL_ID = `${VLLM_VERSION}-${createHash("sha256").update(LOCAL_VLLM_REQUIREMENTS).digest("hex").slice(0, 12)}`;
export const ESCHA_VERSION = "1.2.1-qwen3dense";
export const ESCHA_LIBRARIES_VERSION = "numa-2.0.18-4";
const ESCHA_INSTALL_ID = `${ESCHA_VERSION}-${createHash("sha256").update(LOCAL_ESCHA_REQUIREMENTS).digest("hex").slice(0, 12)}`;
export const UV_VERSION = "0.14.0";
export const LOCAL_PYTHON_VERSION = "3.12.13";
function llamaArchive(name: string, bytes: number, sha256: string, version = LLAMA_VERSION): LocalArtifact {
  return { name, bytes, sha256, url: `https://github.com/ggml-org/llama.cpp/releases/download/${version}/${name}` };
}
export const LOCAL_RUNTIMES = {
  linuxCuda: [
    llamaArchive("llama-b13583-bin-ubuntu-cuda-12.8-x64.tar.gz", 253991269, "aecd6c56304efdfcb8b51358e3bfad0028be55beb65a72ffa7ac602c9916684a"),
    llamaArchive("cudart-llama-b13583-bin-ubuntu-cuda-12.8-x64.tar.gz", 594373748, "a12690b9471b53fcfe954f953c153e477440a00a587dfbd6ae0bc7cc812fc6ef"),
  ],
  linuxCudaArm64: [
    llamaArchive("llama-b13583-bin-ubuntu-cuda-13.5-arm64.tar.gz", 233019791, "98555b9aaa82a186f7ad9e6fddae09362ffa8fcbfca5b588f4214ad0b085cca0"),
    llamaArchive("cudart-llama-b13583-bin-ubuntu-cuda-13.5-arm64.tar.gz", 559873924, "0798dcf315b5fb8f2020ab4e5109468e8bfe0a4b874fa1c0527cff1421258dcc"),
  ],
  metal: [llamaArchive("llama-b13583-bin-macos-arm64.tar.gz", 17884890, "53c7825272a4b4ef0b6798d346a8f0112a17866ae5ba1e3eab2dc1d95df36c55")],
  linux: [llamaArchive("llama-b13583-bin-ubuntu-vulkan-x64.tar.gz", 29472843, "c0e069974ea2a70e844fbc5b51f529819e1994322d5a5c47e08836a059b28ac1")],
  linuxArm64: [llamaArchive("llama-b13583-bin-ubuntu-vulkan-arm64.tar.gz", 24883976, "cb7b2d0c2960191ee81e2df1951a3cf9102ded9bd9cd57594aa72975f2f68c10")],
  linuxRocm: [llamaArchive("llama-b13468-bin-ubuntu-rocm-10.0-x64.tar.gz", 135976676, "edc8af6129f54553980025ff7c65c05a00298c6328b9cc5c8d794b13c5f66dda", LLAMA_ROCM_VERSION)],
  windows: [llamaArchive("llama-b13583-bin-win-vulkan-x64.zip", 31125837, "72b0d51556c6a4f7437563cf8fbe06a0f43a48eb6fabb2a7de790a53ee87c998")],
  cuda: [llamaArchive("llama-b13583-bin-win-cuda-13.5-x64.zip", 239833751, "545e8d5ae84a14b3c06553aa018d1522b33cc149c64416da1d12ea7d16124790"),
    llamaArchive("cudart-llama-bin-win-cuda-13.5-x64.zip", 426314199, "c2bf4cc202bfbaaa7a0b75f5082457c3811326947bb216059b72839d844e9cba")],
};
export const LOCAL_ROCM_ARCHIVES = {
  gfx942: { name: "therock-dist-linux-gfx94X-dcgpu-10.0.0.tar.gz", bytes: 3259456349, sha256: "a7e105c74c26ef88d12f66712a0af1a107ded0405890a8e2389254ed046e7b06",
    url: "https://stable.repo.amd.com/rocm/core/tarball/therock-dist-linux-gfx94X-dcgpu-10.0.0.tar.gz" },
  gfx908: {
    "name": "therock-dist-linux-gfx908-10.0.0.tar.gz",
    "url": "https://stable.repo.amd.com/rocm/core/tarball/therock-dist-linux-gfx908-10.0.0.tar.gz",
    "bytes": 1959475470,
    "sha256": "d66ea48f449cdf9fa3e5d89a608998e465aeef01531be94be5f2cbd80c4712d3"
  },
  gfx90a: {
    "name": "therock-dist-linux-gfx90a-10.0.0.tar.gz",
    "url": "https://stable.repo.amd.com/rocm/core/tarball/therock-dist-linux-gfx90a-10.0.0.tar.gz",
    "bytes": 2123617772,
    "sha256": "19cc76973a79622fd9d9be67101abf2c2a0a997658083e359c5b9accf10fef79"
  },
  gfx950: {
    "name": "therock-dist-linux-gfx950-dcgpu-10.0.0.tar.gz",
    "url": "https://stable.repo.amd.com/rocm/core/tarball/therock-dist-linux-gfx950-dcgpu-10.0.0.tar.gz",
    "bytes": 2358163738,
    "sha256": "3bf27df141e78dbb14e4e1af3b5f8a4238ff8bf97565ccedd965ae4dddc5e9c8"
  },
} satisfies Record<string, LocalArtifact>;
export const UV_ARCHIVES = {
  x64: { name: "uv-x86_64-unknown-linux-gnu.tar.gz", bytes: 17300110,
    sha256: "5ef099434875a9c9178db4c6d058b829f9b0619aaf9258ee38dec848acc216b9",
    url: `https://github.com/astral-sh/uv/releases/download/${UV_VERSION}/uv-x86_64-unknown-linux-gnu.tar.gz` },
  arm64: { name: "uv-aarch64-unknown-linux-gnu.tar.gz", bytes: 16372297,
    sha256: "8c02faed8eca1fba99194a9ee56c4795ff78d894bb28559cc2898257d7a88fef",
    url: `https://github.com/astral-sh/uv/releases/download/${UV_VERSION}/uv-aarch64-unknown-linux-gnu.tar.gz` },
} satisfies Record<"x64" | "arm64", LocalArtifact>;
const UV_ARCHIVE = UV_ARCHIVES.x64;
export const GCC_VERSION = "14.3.0";
const MICROMAMBA_ARCHIVE: LocalArtifact = { name: "micromamba-linux-64", bytes: 18292808,
  sha256: "366cd9cd8be14df1ab8ed50352a82111082a36686b2d389fdb79a92c3fafb3e3",
  url: "https://github.com/mamba-org/micromamba-releases/releases/download/2.9.0-0/micromamba-linux-64" };
export type LocalLog = (message: string) => void;

/** Publish a complete owner record atomically; stale tombstones prevent late
 * recoverers from renaming a fresh replacement held by another process. */
export async function withLocalLock<T>(home: string, name: string, work: () => Promise<T>, waitMs = 0): Promise<T> {
  mkdirPrivate(localRoot(home));
  const lock = path.join(localRoot(home), `${name}.lock`);
  const candidate = `${lock}.candidate-${process.pid}-${randomBytes(8).toString("hex")}`;
  mkdirPrivate(candidate);
  writePrivate(path.join(candidate, "owner.json"), JSON.stringify({ pid: process.pid, instance: localProcessInstance(process.pid) || "" }));
  const deadline = Date.now() + waitMs;
  let acquired = false;
  try {
    for (;;) {
      try {
        // Windows rename may replace a file with a directory. Never use
        // rename itself to detect a legacy file or an empty lock directory.
        if (fs.lstatSync(lock, { throwIfNoEntry: false })) throw Object.assign(new Error("Lock exists"), { code: "EEXIST" });
        fs.renameSync(candidate, lock); acquired = true; break;
      }
      catch (error) {
        if (!["EEXIST", "ENOTEMPTY", "EPERM", "EACCES", "ENOTDIR", "EISDIR"].includes(error?.code)) throw error;
        let stat: fs.Stats;
        try { stat = fs.lstatSync(lock); } catch (readError) { if (readError?.code === "ENOENT") continue; throw readError; }
        if (stat.isSymbolicLink()) throw new Error("The local AI lock must not be a symbolic link.");
        let owner = 0, instance = "";
        try {
          const ownerFile = stat.isDirectory() ? path.join(lock, "owner.json") : lock;
          const record = JSON.parse(fs.readFileSync(ownerFile, "utf8"));
          const pid = untrustedField(record, "pid"), stamp = untrustedField(record, "instance");
          if (isString(stamp) && stamp.length <= 200) instance = stamp;
          if (isNumber(pid) && Number.isSafeInteger(pid) && pid > 0) owner = pid;
        } catch { /* Only abandoned, aged ownerless locks may be reclaimed. */ }
        let stale = !owner && Date.now() - stat.mtimeMs >= 30_000;
        if (owner) stale = localProcessIsGone(owner, instance);
        if (stale) {
          const fingerprint = createHash("sha256").update(`${stat.dev}:${stat.ino}:${stat.birthtimeMs}`).digest("hex").slice(0, 24);
          const tombstone = `${lock}.stale-${fingerprint}`;
          try {
            // Our published directories always contain owner.json. Make an
            // abandoned empty directory non-empty before retaining it too.
            if (stat.isDirectory() && fs.readdirSync(lock).length === 0) writePrivate(path.join(lock, "abandoned"), "");
            fs.renameSync(lock, tombstone);
            continue;
          } catch (reclaim) {
            if (reclaim?.code === "ENOENT") continue;
            if (!["EEXIST", "ENOTEMPTY", "EPERM", "EACCES", "ENOTDIR", "EISDIR"].includes(reclaim?.code)) throw reclaim;
          }
        }
        if (Date.now() >= deadline) throw new Error(`Local AI ${name} is already in progress. Wait for it to finish and retry.`);
        await new Promise(resolve => setTimeout(resolve, 50));
      }
    }
    return await work();
  } finally {
    fs.rmSync(acquired ? lock : candidate, { recursive: true, force: true, maxRetries: 3, retryDelay: 10 });
  }
}

async function hashFile(file: string, hash = createHash("sha256")) {
  for await (const chunk of fs.createReadStream(file)) hash.update(chunk);
  return hash;
}
export async function verifyLocalArtifact(file: string, artifact: LocalArtifact): Promise<boolean> {
  try {
    const stat = fs.lstatSync(file);
    return stat.isFile() && !stat.isSymbolicLink() && stat.size === artifact.bytes && (await hashFile(file)).digest("hex") === artifact.sha256;
  } catch { return false; }
}
async function fetchArtifact(url: string, headers: Record<string, string>, fetchImpl: typeof fetch) {
  let next = url;
  for (let redirects = 0; redirects <= 8; redirects++) {
    if (new URL(next).protocol !== "https:") throw new Error("Local AI downloads must use HTTPS.");
    const response = await fetchImpl(next, { headers, redirect: "manual", signal: AbortSignal.timeout(30 * 60_000) });
    if (![301, 302, 303, 307, 308].includes(response.status)) return response;
    const location = response.headers.get("location");
    await response.body?.cancel();
    if (!location) throw new Error("The model download redirect has no destination.");
    next = new URL(location, next).href;
  }
  throw new Error("Too many redirects downloading a local AI artifact.");
}
/** Stream/resume verified bytes. Never buffer a model in JS memory. */
export async function downloadLocalArtifact(artifact: LocalArtifact, directory: string, { fetchImpl = fetch, log = console.log }: { fetchImpl?: typeof fetch; log?: LocalLog } = {}): Promise<string> {
  if (!/^[a-zA-Z0-9_.-]+$/.test(artifact.name) || [".", ".."].includes(artifact.name) || !/^[a-f0-9]{64}$/.test(artifact.sha256) || !Number.isSafeInteger(artifact.bytes) || artifact.bytes <= 0) throw new Error("Invalid local AI artifact manifest.");
  mkdirPrivate(directory);
  const file = path.join(directory, artifact.name);
  if (await verifyLocalArtifact(file, artifact)) { log(`Already downloaded: ${artifact.name}`); return file; }
  const partial = `${file}.part`;
  // A process can exit after the last byte but before the final rename.
  // Reuse that verified file instead of downloading many GiB again.
  if (await verifyLocalArtifact(partial, artifact)) { fs.renameSync(partial, file); return file; }
  let offset = 0;
  if (fs.existsSync(partial)) {
    const stat = fs.lstatSync(partial);
    if (!stat.isFile() || stat.isSymbolicLink()) throw new Error("The partial model download is not a regular file.");
    offset = stat.size;
    if (offset >= artifact.bytes) { fs.unlinkSync(partial); offset = 0; }
  }
  const headers: Record<string, string> = {};
  if (offset) headers.range = `bytes=${offset}-`;
  const response = await fetchArtifact(artifact.url, headers, fetchImpl);
  if (!response.ok || !response.body) throw new Error(`Download failed for ${artifact.name} (HTTP ${response.status}); rerun betterwright --local to resume.`);
  if (response.status === 206) {
    if (response.headers.get("content-range") !== `bytes ${offset}-${artifact.bytes - 1}/${artifact.bytes}`) {
      await response.body.cancel(); throw new Error("The model server returned an unexpected byte range.");
    }
  } else offset = 0;
  const hash = offset ? await hashFile(partial) : createHash("sha256");
  const fd = fs.openSync(partial, offset ? "a" : "w", 0o600);
  const reader = response.body.getReader();
  let downloaded = offset, lastLog = 0;
  log(`Downloading ${artifact.name} (${(artifact.bytes / GIB).toFixed(2)} GiB)${offset ? " — resuming" : ""}`);
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      if (downloaded + value.byteLength > artifact.bytes) throw new Error("The download exceeded its pinned size.");
      let written = 0;
      while (written < value.byteLength) written += fs.writeSync(fd, value, written, value.byteLength - written);
      hash.update(value); downloaded += value.byteLength;
      if (Date.now() - lastLog > 10_000) { log(`  ${Math.floor(downloaded / artifact.bytes * 100)}% — ${(downloaded / GIB).toFixed(2)} GiB`); lastLog = Date.now(); }
    }
  } finally { fs.closeSync(fd); await reader.cancel().catch(() => {}); }
  if (downloaded !== artifact.bytes) throw new Error("The model download was interrupted. Rerun the same command to resume.");
  if (hash.digest("hex") !== artifact.sha256) { fs.unlinkSync(partial); throw new Error(`Checksum mismatch for ${artifact.name}; the file was rejected.`); }
  fs.renameSync(partial, file);
  return file;
}

function findExecutable(directory: string, name: string): string | null {
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    if (entry.name === name) {
      const file = path.join(directory, entry.name);
      if (entry.isFile()) return file;
      if (entry.isSymbolicLink() && fs.realpathSync(file).startsWith(`${path.resolve(directory)}${path.sep}`) && fs.statSync(file).isFile()) return file;
    }
    if (entry.isDirectory()) { const nested = findExecutable(path.join(directory, entry.name), name); if (nested) return nested; }
  }
  return null;
}
export function llamaRuntimeKey(platform: string, backend: string, arch: string = process.arch): keyof typeof LOCAL_RUNTIMES {
  if (platform === "darwin") return "metal";
  if (platform === "linux") {
    if (arch === "arm64") {
      if (backend === "rocm") throw new Error("Linux ARM64 does not publish a managed ROCm runtime; use CUDA or Vulkan.");
      return backend === "cuda" ? "linuxCudaArm64" : "linuxArm64";
    }
    return backend === "cuda" ? "linuxCuda" : backend === "rocm" ? "linuxRocm" : "linux";
  }
  if (platform === "win32") return backend === "cuda" ? "cuda" : "windows";
  throw new Error("No managed inference runtime is published for this platform.");
}
export function runtimeDirectory(plan: LocalPlan, home = defaultHome()) {
  const id = plan.runtime === "escha" ? `escha-${ESCHA_INSTALL_ID}` : plan.runtime === "vllm" ? `vllm-${VLLM_VERSION}` : `llama-${llamaVersionForBackend(plan.gpu.backend)}-${llamaRuntimeKey(plan.platform, plan.gpu.backend, plan.arch)}`;
  return path.join(localRoot(home), "runtimes", id);
}
export function localRuntimeExecutable(plan: LocalPlan, home = defaultHome()) {
  const directory = runtimeDirectory(plan, home);
  const executable = plan.runtime === "escha" ? path.join(directory, "venv", "bin", "python") : plan.runtime === "vllm" ? path.join(directory, "venv", "bin", "vllm") :
    fs.existsSync(directory) ? findExecutable(directory, plan.platform === "win32" ? "llama-server.exe" : "llama-server") : null;
  if (!executable || !fs.existsSync(executable)) throw new Error("The managed local runtime is missing. Run betterwright --local to repair it.");
  return executable;
}
/** Cheap diagnostics: full SHA verification remains mandatory at startup. */
export function hasReadyLocalInstallation(home = defaultHome()): boolean {
  try {
    const plan = readLocalPlan(home);
    if (!plan) return false;
    const executable = localRuntimeExecutable(plan, home);
    if (!fs.statSync(executable).isFile() || !fs.statSync(executable).size) return false;
    const version = plan.runtime === "escha" ? ESCHA_INSTALL_ID : plan.runtime === "vllm" ? VLLM_INSTALL_ID : llamaVersionForBackend(plan.gpu.backend);
    if (fs.readFileSync(path.join(runtimeDirectory(plan, home), ".ready"), "utf8").trim() !== version) return false;
    if (plan.runtime === "vllm") {
      const env = localRuntimeEnvironment(plan, home);
      if (!env.CC || !env.CXX || !env.CUDA_HOME || ![env.CC, env.CXX, path.join(env.CUDA_HOME, "bin", "nvcc"), path.join(env.CUDA_HOME, "lib", "libcudart.so.13")].every(file => fs.existsSync(file))) return false;
    }
    if (plan.runtime === "escha") {
      const env = localRuntimeEnvironment(plan, home);
      if (!env.CC || !env.CXX || !fs.existsSync(env.CC) || !fs.existsSync(env.CXX)) return false;
      if (!hasEschaLibraries(home)) return false;
    }
    if (plan.gpu.backend === "rocm") {
      const env = localRuntimeEnvironment(plan, home);
      if (!env.ROCM_PATH || !["libamdhip64.so.7", "libhipblas.so.3", "librocblas.so.5"].every(file => fs.existsSync(path.join(env.ROCM_PATH || "", "lib", file)))) return false;
    }
    return localInstallArtifacts(plan, home).every(({ artifact, directory }) => {
      const stat = fs.lstatSync(path.join(directory, artifact.name));
      return stat.isFile() && stat.size === artifact.bytes;
    });
  } catch { return false; }
}
function linuxCudartSubdir(version: string, arch: string) {
  return arch === "arm64"
    ? `cudart-llama-${version}-bin-ubuntu-cuda-13.5-arm64`
    : `cudart-llama-${version}-bin-ubuntu-cuda-12.8-x64`;
}
export function llamaRuntimeEnvironment(platform: string, home = defaultHome(), backend = "vulkan", gfx = "", arch: string = process.arch): NodeJS.ProcessEnv {
  if (platform !== "linux") return { ...process.env };
  const root = path.join(localRoot(home), "runtimes");
  const version = llamaVersionForBackend(backend);
  const runtimeDir = path.join(root, `llama-${version}-${llamaRuntimeKey(platform, backend, arch)}`);
  const app = path.join(runtimeDir, `llama-${version}`);
  const cudart = path.join(runtimeDir, linuxCudartSubdir(version, arch));
  const rocm = LOCAL_ROCM_ARCHIVES[gfx] ? path.join(root, `rocm-10.0.0-${gfx}`) : "";
  const env: NodeJS.ProcessEnv = { ...process.env, LD_LIBRARY_PATH: [app,
    ...(arch === "x64" ? [path.join(root, "linux-libraries-2", "lib")] : []),
    ...(backend === "rocm" && rocm ? [path.join(rocm, "lib")] : []),
    ...(backend === "cuda" ? [cudart] : []), process.env.LD_LIBRARY_PATH].filter(Boolean).join(path.delimiter) };
  if (backend === "cuda" || backend === "rocm") env.GGML_BACKEND_PATH = path.join(app, backend === "cuda" ? "libggml-cuda.so" : "libggml-hip.so");
  else delete env.GGML_BACKEND_PATH;
  if (backend === "rocm" && rocm) { env.ROCM_PATH = rocm; env.HIP_PATH = rocm; }
  return env;
}
export function localRuntimeEnvironment(plan: LocalPlan, home = defaultHome()): NodeJS.ProcessEnv {
  if (plan.runtime === "escha") {
    const compiler = path.join(localRoot(home), "runtimes", `gcc-${GCC_VERSION}`);
    const compilerBin = path.join(compiler, "bin");
    const bin = path.join(runtimeDirectory(plan, home), "venv", "bin");
    return { ...process.env, PATH: [bin, compilerBin, process.env.PATH].filter(Boolean).join(path.delimiter),
      CC: path.join(compilerBin, "x86_64-conda-linux-gnu-gcc"), CXX: path.join(compilerBin, "x86_64-conda-linux-gnu-g++"),
      LD_LIBRARY_PATH: [path.join(eschaLibrariesDirectory(home), "lib"), path.join(compiler, "lib"), process.env.LD_LIBRARY_PATH].filter(Boolean).join(path.delimiter) };
  }
  if (plan.runtime !== "vllm") return llamaRuntimeEnvironment(plan.platform, home, plan.gpu.backend, plan.gpu.gfx, plan.arch);
  const compiler = path.join(localRoot(home), "runtimes", `gcc-${GCC_VERSION}`);
  const compilerBin = path.join(compiler, "bin");
  const bin = path.join(runtimeDirectory(plan, home), "venv", "bin");
  const cuda = path.join(runtimeDirectory(plan, home), "venv", "lib", "python3.12", "site-packages", "nvidia", "cu13");
  return { ...process.env, PATH: [bin, compilerBin, path.join(cuda, "bin"), process.env.PATH].filter(Boolean).join(path.delimiter),
    CUDA_HOME: cuda, CUDA_PATH: cuda, NVCC_CCBIN: path.join(compilerBin, "x86_64-conda-linux-gnu-g++"),
    CC: path.join(compilerBin, "x86_64-conda-linux-gnu-gcc"), CXX: path.join(compilerBin, "x86_64-conda-linux-gnu-g++"),
    LD_LIBRARY_PATH: [path.join(compiler, "lib"), path.join(cuda, "lib"), process.env.LD_LIBRARY_PATH].filter(Boolean).join(path.delimiter) };
}
async function extractRuntime(archive: string, directory: string) {
  // Portable GPU SDKs contain several GiB and many more entries than a
  // small inference executable. Keep extraction bounded independently of probes.
  const listing = await runLocalProbe("tar", ["-tf", archive], process.env, 10 * 60_000, 32 * 1024 * 1024);
  if (listing.trim().split(/\r?\n/).some(name => name.startsWith("/") || name.includes("\\") || /^[a-z]:/i.test(name) || name.split("/").includes(".."))) {
    throw new Error("Unsafe path in the pinned inference runtime archive.");
  }
  mkdirPrivate(directory);
  await runLocalProbe("tar", ["--no-same-owner", "-xf", archive, "-C", directory], process.env, 10 * 60_000);
}
/** Only publish a complete, validated extraction. Setup holds the install lock. */
export async function stageLocalRuntime(directory: string, populate: (staging: string) => Promise<void>) {
  const staging = `${directory}.installing`;
  fs.rmSync(staging, { recursive: true, force: true });
  mkdirPrivate(staging);
  try {
    await populate(staging);
    fs.rmSync(directory, { recursive: true, force: true });
    fs.renameSync(staging, directory);
  } finally { fs.rmSync(staging, { recursive: true, force: true }); }
}
export async function localRuntimeReady(directory: string, version: string, executable: string | null, args = ["--version"], env: NodeJS.ProcessEnv = process.env): Promise<boolean> {
  try {
    if (!executable || fs.readFileSync(path.join(directory, ".ready"), "utf8") !== version || !fs.statSync(executable).isFile()) return false;
    await runLocalProbe(executable, args, env);
    return true;
  } catch { return false; }
}
async function installCondaArchives(directory: string, artifacts: LocalArtifact[], home: string, log: LocalLog) {
    const managerDirectory = path.join(localRoot(home), "runtimes", "micromamba-2.9.0");
    const archive = await downloadLocalArtifact(MICROMAMBA_ARCHIVE, path.join(localRoot(home), "downloads"), { log });
    await stageLocalRuntime(managerDirectory, async staging => {
      mkdirPrivate(path.join(staging, "bin"));
      const manager = path.join(staging, "bin", "micromamba");
      fs.copyFileSync(archive, manager); fs.chmodSync(manager, 0o700);
      await runLocalProbe(manager, ["--version"]);
    });
    const files: string[] = [];
    for (const artifact of artifacts) files.push(await downloadLocalArtifact(artifact, path.join(localRoot(home), "downloads", "toolchain"), { log }));
    const manifest = path.join(localRoot(home), "runtimes", `${path.basename(directory)}-explicit.txt`);
    writePrivate(manifest, `@EXPLICIT\n${files.map(file => pathToFileURL(file).href).join("\n")}\n`);
    // Conda embeds the installation prefix; build at its final private path.
    fs.rmSync(directory, { recursive: true, force: true });
    await runInstall(path.join(managerDirectory, "bin", "micromamba"), ["create", "--no-rc", "--offline", "--yes", "--prefix", directory, "--file", manifest],
      { ...process.env, MAMBA_ROOT_PREFIX: path.join(localRoot(home), "compiler-cache") });
}
export async function installLlamaRuntime(platform: string, backend: string, home = defaultHome(), log: LocalLog = console.log, gfx = "", arch: string = process.arch): Promise<string> {
  const version = llamaVersionForBackend(backend);
  const env = llamaRuntimeEnvironment(platform, home, backend, gfx, arch);
  if (platform === "linux" && arch === "x64") {
    const libraries = path.join(localRoot(home), "runtimes", "linux-libraries-2");
    const ready = path.join(libraries, ".ready");
    if (!fs.existsSync(ready) || !["libgomp.so.1", "libstdc++.so.6", "libvulkan.so.1", "libzstd.so.1"].every(file => fs.existsSync(path.join(libraries, "lib", file)))) {
      await installCondaArchives(libraries, LOCAL_LINUX_LIBRARIES, home, log);
      fs.writeFileSync(ready, "2", { mode: 0o600 });
    }
  }
  if (platform === "linux" && backend === "rocm") {
    const artifact = LOCAL_ROCM_ARCHIVES[gfx];
    if (!artifact) throw new Error("No reviewed ROCm runtime is available for this GPU architecture. Try a working Vulkan driver.");
    const directory = path.join(localRoot(home), "runtimes", `rocm-10.0.0-${gfx}`);
    const libraries = ["libamdhip64.so.7", "libhipblas.so.3", "librocblas.so.5"];
    if (!fs.existsSync(path.join(directory, ".ready")) || !libraries.every(file => fs.existsSync(path.join(directory, "lib", file)))) {
      const disk = fs.statfsSync(localRoot(home));
      const required = artifact.bytes * 5 + 5 * GIB;
      if (Number(disk.bavail) * Number(disk.bsize) < required) throw new Error(`The private ROCm runtime needs ${(required / GIB).toFixed(1)} GiB of free disk space for download, extraction and safety headroom. No model weights were downloaded.`);
      const archive = await downloadLocalArtifact(artifact, path.join(localRoot(home), "downloads"), { log });
      await stageLocalRuntime(directory, async staging => {
        await extractRuntime(archive, staging);
        if (!libraries.every(file => fs.existsSync(path.join(staging, "lib", file)))) throw new Error("The ROCm archive is missing its required GPU libraries.");
        fs.writeFileSync(path.join(staging, ".ready"), "10.0.0", { mode: 0o600 });
      });
    }
  }
  const key = llamaRuntimeKey(platform, backend, arch);
  const directory = path.join(localRoot(home), "runtimes", `llama-${version}-${key}`);
  const ready = path.join(directory, ".ready");
  const name = platform === "win32" ? "llama-server.exe" : "llama-server";
  const cached = fs.existsSync(directory) ? findExecutable(directory, name) : null;
  if (!await localRuntimeReady(directory, version, cached, ["--version"], env)) {
    await stageLocalRuntime(directory, async staging => {
      for (const artifact of LOCAL_RUNTIMES[key]) {
        const archive = await downloadLocalArtifact(artifact, path.join(localRoot(home), "downloads"), { log });
        await extractRuntime(archive, staging);
      }
      const executable = findExecutable(staging, platform === "win32" ? "llama-server.exe" : "llama-server");
      if (!executable) throw new Error("The inference runtime archive contains no llama-server.");
      if (platform !== "win32") fs.chmodSync(executable, 0o755);
      const cudart = path.join(staging, linuxCudartSubdir(version, arch));
      const probeEnv = platform === "linux" ? { ...env, GGML_BACKEND_PATH: backend === "cuda" || backend === "rocm" ? path.join(path.dirname(executable), backend === "cuda" ? "libggml-cuda.so" : "libggml-hip.so") : undefined, LD_LIBRARY_PATH: [path.dirname(executable), ...(backend === "cuda" ? [cudart] : []), env.LD_LIBRARY_PATH].filter(Boolean).join(path.delimiter) } : env;
      await runLocalProbe(executable, ["--version"], probeEnv);
      fs.writeFileSync(path.join(staging, ".ready"), version, { mode: 0o600 });
    });
  }
  const executable = findExecutable(directory, platform === "win32" ? "llama-server.exe" : "llama-server");
  if (!executable) throw new Error("The inference runtime archive contains no llama-server.");
  if (platform !== "win32") fs.chmodSync(executable, 0o755);
  await runLocalProbe(executable, ["--version"], env);
  fs.writeFileSync(ready, version, { mode: 0o600 });
  return executable;
}
function runInstall(command: string, args: string[], env: NodeJS.ProcessEnv): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { env, stdio: ["ignore", "inherit", "inherit"], windowsHide: true });
    const timer = setTimeout(() => child.kill("SIGKILL"), 30 * 60_000);
    child.once("error", error => { clearTimeout(timer); reject(error); });
    child.once("exit", (code, signal) => { clearTimeout(timer); if (code === 0) resolve(); else reject(new Error(`The managed runtime installer failed (${signal || code}). Rerun betterwright --local to retry.`)); });
  });
}
function eschaLibrariesDirectory(home: string) {
  return path.join(localRoot(home), "runtimes", `escha-libraries-${ESCHA_LIBRARIES_VERSION}`);
}
function hasEschaLibraries(home: string) {
  try {
    const directory = eschaLibrariesDirectory(home);
    const library = fs.statSync(path.join(directory, "lib", "libnuma.so.1"));
    return library.isFile() && library.size > 0 && fs.readFileSync(path.join(directory, ".ready"), "utf8") === ESCHA_LIBRARIES_VERSION;
  } catch { return false; }
}
function eschaLibraryProbe(home: string) {
  // Load the managed file by absolute path, so a system copy cannot hide a
  // damaged private installation during repair checks.
  return ["-c", "import ctypes,sys; ctypes.CDLL(sys.argv[1])", path.join(eschaLibrariesDirectory(home), "lib", "libnuma.so.1")];
}
async function eschaLibrariesReady(plan: LocalPlan, home: string, python: string) {
  return hasEschaLibraries(home) && await localRuntimeReady(eschaLibrariesDirectory(home), ESCHA_LIBRARIES_VERSION, python,
    eschaLibraryProbe(home), localRuntimeEnvironment(plan, home));
}
/** Escha ships its own SGLang fork and a CUDA-12 Torch ABI. Keep this
 * environment separate from vLLM's CUDA-13 dependencies. */
async function installEschaRuntime(plan: LocalPlan, home: string, log: LocalLog): Promise<string> {
  if (plan.platform !== "linux" || plan.arch !== "x64" || plan.gpu.backend !== "cuda" || plan.gpu.compute < 8 || !plan.gpu.uuid) {
    throw new Error("The Escha runtime requires Linux x64 and an NVIDIA Ampere-or-newer GPU.");
  }
  const libc = await runLocalProbe("getconf", ["GNU_LIBC_VERSION"]).catch(() => "");
  const version = libc.match(/glibc\s+(\d+)\.(\d+)/);
  if (!version || Number(version[1]) < 2 || Number(version[1]) === 2 && Number(version[2]) < 35) {
    throw new Error("The pinned Escha dependency set requires glibc 2.35+ (Ubuntu 22.04+). No model weights were downloaded.");
  }
  const compiler = path.join(localRoot(home), "runtimes", `gcc-${GCC_VERSION}`);
  const gcc = path.join(compiler, "bin", "x86_64-conda-linux-gnu-gcc");
  const gxx = path.join(compiler, "bin", "x86_64-conda-linux-gnu-g++");
  if (!await localRuntimeReady(compiler, GCC_VERSION, gcc) || !await localRuntimeReady(compiler, GCC_VERSION, gxx)) {
    await installCondaArchives(compiler, LOCAL_GCC_ARTIFACTS, home, log);
    await runLocalProbe(gcc, ["--version"]); await runLocalProbe(gxx, ["--version"]);
    fs.writeFileSync(path.join(compiler, ".ready"), GCC_VERSION, { mode: 0o600 });
  }
  const directory = runtimeDirectory(plan, home), python = path.join(directory, "venv", "bin", "python");
  const ready = path.join(directory, ".ready");
  if (!await localRuntimeReady(directory, ESCHA_INSTALL_ID, python)) {
    fs.rmSync(ready, { force: true });
    const uvDirectory = path.join(localRoot(home), "runtimes", `uv-${UV_VERSION}`);
    const archive = await downloadLocalArtifact(UV_ARCHIVE, path.join(localRoot(home), "downloads"), { log });
    await stageLocalRuntime(uvDirectory, async staging => {
      await extractRuntime(archive, staging);
      const uv = findExecutable(staging, "uv");
      if (!uv) throw new Error("The pinned uv archive contains no executable.");
      await runLocalProbe(uv, ["--version"]);
    });
    const uv = findExecutable(uvDirectory, "uv");
    if (!uv) throw new Error("The pinned uv archive contains no executable.");
    const env = { ...process.env, UV_PYTHON_INSTALL_DIR: path.join(localRoot(home), "python"), UV_CACHE_DIR: path.join(localRoot(home), "uv-cache") };
    mkdirPrivate(directory);
    log(`Installing isolated Python ${LOCAL_PYTHON_VERSION} and Escha ${ESCHA_VERSION}.`);
    await runInstall(uv, ["venv", "--clear", "--python", LOCAL_PYTHON_VERSION, "--managed-python", path.join(directory, "venv")], env);
    const requirements = path.join(directory, "requirements.txt");
    writePrivate(requirements, LOCAL_ESCHA_REQUIREMENTS);
    await runInstall(uv, ["pip", "sync", "--only-binary", ":all:", "--python", python, requirements], env);
  }
  fs.rmSync(ready, { force: true });
  if (!await eschaLibrariesReady(plan, home, python)) {
    const libraries = eschaLibrariesDirectory(home);
    await installCondaArchives(libraries, LOCAL_ESCHA_LIBRARIES, home, log);
    await runLocalProbe(python, eschaLibraryProbe(home), localRuntimeEnvironment(plan, home));
    fs.writeFileSync(path.join(libraries, ".ready"), ESCHA_LIBRARIES_VERSION, { mode: 0o600 });
  }
  await runLocalProbe(python, ["-c", "import torch,escha,sglang,transformers; assert torch.__version__ == '2.9.1+cu128'; assert transformers.__version__ == '5.10.2'; assert torch.cuda.is_available(); assert hasattr(torch.ops.escha, 'escha_gemv'); from triton.backends.nvidia.driver import CudaUtils; CudaUtils(); from sglang.srt.multimodal.processors.qwen_vl import QwenVLImageProcessor; print(torch.cuda.get_device_name(0))"],
    { ...localRuntimeEnvironment(plan, home), CUDA_VISIBLE_DEVICES: plan.gpu.uuid }, 120_000);
  fs.writeFileSync(ready, ESCHA_INSTALL_ID, { mode: 0o600 });
  return python;
}

export async function installLocalRuntime(plan: LocalPlan, home = defaultHome(), log: LocalLog = console.log) {
  if (plan.runtime === "escha") return installEschaRuntime(plan, home, log);
  if (plan.runtime !== "vllm") return installLlamaRuntime(plan.platform, plan.gpu.backend, home, log, plan.gpu.gfx, plan.arch);
  if (process.platform !== "linux" || process.arch !== "x64") throw new Error("The managed vLLM runtime requires Linux x64.");
  const libc = await runLocalProbe("getconf", ["GNU_LIBC_VERSION"]).catch(() => "");
  const version = libc.match(/glibc\s+(\d+)\.(\d+)/);
  if (!version || Number(version[1]) < 2 || Number(version[1]) === 2 && Number(version[2]) < 35) {
    throw new Error("The pinned vLLM wheels require glibc 2.35 or newer (for example Ubuntu 22.04+). No model weights were downloaded.");
  }
  const directory = runtimeDirectory(plan, home);
  const ready = path.join(directory, ".ready");
  // CUDA JIT requires libstdc++ on x86; install a complete private GNU toolchain.
  const compilerDirectory = path.join(localRoot(home), "runtimes", `gcc-${GCC_VERSION}`);
  const gcc = path.join(compilerDirectory, "bin", "x86_64-conda-linux-gnu-gcc");
  const gxx = path.join(compilerDirectory, "bin", "x86_64-conda-linux-gnu-g++");
  if (!await localRuntimeReady(compilerDirectory, GCC_VERSION, gcc) || !await localRuntimeReady(compilerDirectory, GCC_VERSION, gxx)) {
    await installCondaArchives(compilerDirectory, LOCAL_GCC_ARTIFACTS, home, log);
    await runLocalProbe(gcc, ["--version"]); await runLocalProbe(gxx, ["--version"]);
    fs.writeFileSync(path.join(compilerDirectory, ".ready"), GCC_VERSION, { mode: 0o600 });
  }
  const cuda = path.join(directory, "venv", "lib", "python3.12", "site-packages", "nvidia", "cu13");
  const nvcc = path.join(cuda, "bin", "nvcc"), env = localRuntimeEnvironment(plan, home);
  const cudaFiles = ["include/cuda_runtime.h", "lib/libcudart.so.13", "lib64/libcudart.so.13"];
  if (!await localRuntimeReady(directory, VLLM_INSTALL_ID, path.join(directory, "venv", "bin", "vllm")) ||
    !await localRuntimeReady(directory, VLLM_INSTALL_ID, nvcc) || !cudaFiles.every(file => fs.existsSync(path.join(cuda, file)))) {
    fs.rmSync(ready, { force: true });
    const uvDirectory = path.join(localRoot(home), "runtimes", `uv-${UV_VERSION}`);
    const archive = await downloadLocalArtifact(UV_ARCHIVE, path.join(localRoot(home), "downloads"), { log });
    await stageLocalRuntime(uvDirectory, async staging => {
      await extractRuntime(archive, staging);
      const uv = findExecutable(staging, "uv");
      if (!uv) throw new Error("The pinned uv archive contains no executable.");
      await runLocalProbe(uv, ["--version"]);
    });
    const uv = findExecutable(uvDirectory, "uv");
    if (!uv) throw new Error("The pinned uv archive contains no executable.");
    const env = { ...process.env, UV_PYTHON_INSTALL_DIR: path.join(localRoot(home), "python"), UV_CACHE_DIR: path.join(localRoot(home), "uv-cache") };
    mkdirPrivate(directory);
    log(`Installing isolated Python ${LOCAL_PYTHON_VERSION} and vLLM ${VLLM_VERSION} (this can take several minutes).`);
    await runInstall(uv, ["venv", "--clear", "--python", LOCAL_PYTHON_VERSION, "--managed-python", path.join(directory, "venv")], env);
    const requirements = path.join(directory, "requirements.txt");
    writePrivate(requirements, LOCAL_VLLM_REQUIREMENTS);
    await runInstall(uv, ["pip", "sync", "--only-binary", ":all:", "--python", path.join(directory, "venv", "bin", "python"), requirements], env);
  }
  // NVIDIA wheels use lib/ while nvcc and FlashInfer expect lib64/.
  if (!fs.existsSync(path.join(cuda, "lib64"))) fs.symlinkSync("lib", path.join(cuda, "lib64"));
  for (const library of ["cudart", "nvrtc"]) {
    const link = path.join(cuda, "lib", `lib${library}.so`);
    if (!fs.existsSync(link)) fs.symlinkSync(`lib${library}.so.13`, link);
  }
  fs.rmSync(ready, { force: true });
  await runLocalProbe(nvcc, ["--version"], env);
  const driverLink = path.join(cuda, "lib", "libcuda.so");
  if (!fs.existsSync(driverLink)) {
    const driver = await runLocalProbe(path.join(directory, "venv", "bin", "python"), ["-c", "from pathlib import Path; from triton.backends.nvidia.driver import libcuda_dirs; print(next(str((Path(d)/'libcuda.so.1').resolve()) for d in libcuda_dirs() if (Path(d)/'libcuda.so.1').is_file()))"], env);
    fs.symlinkSync(driver.trim(), driverLink);
  }
  const check = fs.mkdtempSync(path.join(directory, "cuda-check-"));
  try {
    const source = path.join(check, "probe.cu");
    writePrivate(source, "#include <cuda_runtime.h>\n__global__ void bw_probe(float *x) { x[0] = 1.0f; }\n");
    await runLocalProbe(nvcc, ["-c", source, `-arch=sm_${Math.round(plan.gpu.compute * 10)}`, "-o", path.join(check, "probe.o")], env, 120_000);
    const linkSource = path.join(check, "link.cpp");
    writePrivate(linkSource, "int main() { return 0; }\n");
    await runLocalProbe(gxx, [linkSource, "-Wl,--no-as-needed", `-L${path.join(cuda, "lib")}`, "-lcudart", "-lnvrtc", "-lcuda", "-o", path.join(check, "link")], env);
  } catch (error) {
    fs.rmSync(path.join(compilerDirectory, ".ready"), { force: true });
    throw error;
  } finally { fs.rmSync(check, { recursive: true, force: true }); }
  fs.writeFileSync(ready, VLLM_INSTALL_ID, { mode: 0o600 });
  return localRuntimeExecutable(plan, home);
}
export async function checkLocalDisk(plan: LocalPlan, home = defaultHome()) {
  let existing = path.resolve(home);
  while (!fs.existsSync(existing) && path.dirname(existing) !== existing) existing = path.dirname(existing);
  const stats = fs.statfsSync(existing);
  const available = Number(stats.bavail) * Number(stats.bsize);
  let pending = 0;
  for (const { artifact: file, directory } of localInstallArtifacts(plan, home)) {
    const complete = path.join(directory, file.name);
    if (await verifyLocalArtifact(complete, file)) continue;
    const partial = `${complete}.part`;
    if (await verifyLocalArtifact(partial, file)) continue;
    const stat = fs.existsSync(partial) ? fs.lstatSync(partial) : null;
    const downloaded = stat?.isFile() && stat.size < file.bytes ? stat.size : 0;
    pending += file.bytes - downloaded;
  }
  let installed = false;
  try {
    installed = await localRuntimeReady(runtimeDirectory(plan, home), plan.runtime === "escha" ? ESCHA_INSTALL_ID : plan.runtime === "vllm" ? VLLM_INSTALL_ID : llamaVersionForBackend(plan.gpu.backend), localRuntimeExecutable(plan, home), ["--version"], localRuntimeEnvironment(plan, home));
    if (installed && plan.runtime === "vllm") {
      const env = localRuntimeEnvironment(plan, home);
      installed = Boolean(env.CC && env.CXX && env.CUDA_HOME && [env.CC, env.CXX, path.join(env.CUDA_HOME, "bin", "nvcc"), path.join(env.CUDA_HOME, "lib64", "libcudart.so.13"), path.join(env.CUDA_HOME, "include", "cuda_runtime.h")].every(file => fs.existsSync(file)));
    }
    if (installed && plan.runtime === "escha") {
      const compiler = path.join(localRoot(home), "runtimes", `gcc-${GCC_VERSION}`);
      const env = localRuntimeEnvironment(plan, home);
      installed = await localRuntimeReady(compiler, GCC_VERSION, env.CC || null) &&
        await localRuntimeReady(compiler, GCC_VERSION, env.CXX || null) &&
        await eschaLibrariesReady(plan, home, localRuntimeExecutable(plan, home));
    }
  } catch { /* Damaged runtimes reserve the full repair allowance. */ }
  const required = pending + (installed ? 0 : plan.runtime !== "llama.cpp" ? 30 : 2) * GIB + 5 * GIB;
  if (available < required) throw new Error(`Local AI needs ${(required / GIB).toFixed(1)} GiB of free disk space including runtime and safety headroom; ${(available / GIB).toFixed(1)} GiB is available.`);
  return { available, required };
}

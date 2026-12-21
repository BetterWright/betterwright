// Hardware recommendations and persisted selection for BetterWright's own
// harness. The SDK/browser/skill paths never read or start a local model.
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { mkdirPrivate, writePrivate } from "./fs-private.js";
import { defaultHome } from "./home.js";
import { LOCAL_DFLASH2, LOCAL_MODELS, type LocalArtifact, type LocalDraft, type LocalModel } from "./local-ai-catalog.js";
import { isNumber, isString, type UntrustedValue, untrustedField } from "./untrusted-value.js";

export const GIB = 1024 ** 3;
// Measured Escha MTP peak: 23,051 MiB. Keep at least 1.2 GiB extra
// capacity instead of trusting a card's marketed "24 GB" class.
const ESCHA_MIN_MEMORY = 23.75 * GIB;
const VALID_EFFORTS: readonly string[] = ["none", "low", "medium", "high", "xhigh", "max"];
const VALID_CONTEXTS: readonly number[] = [32768, 65536, 131072];

/** The HTTP API and Qwen template use different names for their highest effort. */
export function localQwenReasoning(effort = "none") {
  if (!VALID_EFFORTS.includes(effort)) {
    throw new Error("Compact Qwen reasoning effort must be none, low, medium, high, xhigh, or max.");
  }
  const template = effort === "low" ? "low" : ["high", "xhigh", "max"].includes(effort) ? "xhigh" : "medium";
  return { effort: template === "xhigh" ? "high" : template,
    chat_template_kwargs: { enable_thinking: effort !== "none", reasoning_effort: template } };
}

export interface LocalModelRequestProfile {
  effort: string;
  bodyExtra: Record<string, UntrustedValue>;
  preserveReasoning: boolean;
  probeBodyExtra: Record<string, UntrustedValue>;
  probeMaxTokens: number;
}

/** Per-model sampling, reasoning effort, and probe parameters matched to each
 * reviewed model's Jinja chat template so setup probes and multi-turn tool
 * calls never trip template assertions. */
export function localModelRequestProfile(modelId: string, requestedEffort?: string, preference: LocalPreference = "balanced", runtime: LocalModel["runtime"] = "llama.cpp"): LocalModelRequestProfile {
  if (requestedEffort !== undefined && !VALID_EFFORTS.includes(requestedEffort)) {
    throw new Error("Local reasoning effort must be none, low, medium, high, xhigh, or max.");
  }
  const llamaKvCache: Record<string, UntrustedValue> = runtime === "llama.cpp" ? { cache_prompt: true, id_slot: 0 } : {};
  if (modelId === "mistral-5-nano") {
    const raw = requestedEffort || (preference === "speed" ? "low" : "high");
    const mapped = ["none", "low"].includes(raw) ? "low" : ["xhigh", "max"].includes(raw) ? "max" : "high";
    return {
      effort: mapped === "max" ? "high" : mapped,
      bodyExtra: { ...llamaKvCache, temperature: 1.0, top_p: 1.0, min_p: 0.005, chat_template_kwargs: { reasoning_effort: mapped } },
      preserveReasoning: true,
      probeBodyExtra: { reasoning_effort: "low", chat_template_kwargs: { reasoning_effort: "low" } },
      probeMaxTokens: 1024,
    };
  }
  if (modelId === "qwen4-35b") {
    const raw = requestedEffort || (preference === "speed" ? "low" : "high");
    const mapped = raw === "none" ? "off" : raw === "low" ? "low" : ["xhigh", "max"].includes(raw) ? "xhigh" : "high";
    const thinking = mapped !== "off";
    return {
      effort: mapped === "off" ? "none" : mapped === "xhigh" ? "high" : mapped,
      bodyExtra: { ...llamaKvCache, temperature: thinking ? 1.0 : 0.7, top_p: thinking ? 0.95 : 0.8, top_k: 20,
        chat_template_kwargs: { reasoning_effort: mapped, preserve_thinking: true } },
      preserveReasoning: true,
      probeBodyExtra: { chat_template_kwargs: { reasoning_effort: "off", preserve_thinking: true } },
      probeMaxTokens: 512,
    };
  }
  if (modelId === "muse-glimmer-1.5" || modelId === "muse-glimmer-1.5-nvfp4") {
    const raw = requestedEffort || (preference === "speed" ? "low" : "medium");
    const mapped = ["none", "low"].includes(raw) ? "low" : raw === "medium" ? "medium" : ["xhigh", "max"].includes(raw) ? "xhigh" : "high";
    return {
      effort: mapped === "xhigh" ? "high" : mapped,
      bodyExtra: { ...llamaKvCache, temperature: 1.0, top_p: 0.95, top_k: 64, chat_template_kwargs: { reasoning_effort: mapped } },
      preserveReasoning: true,
      probeBodyExtra: { reasoning_effort: "low", chat_template_kwargs: { reasoning_effort: "low" } },
      probeMaxTokens: 1024,
    };
  }
  if (modelId === "inkling-2-mini") {
    const raw = requestedEffort || (preference === "speed" ? "low" : "medium");
    return {
      effort: ["xhigh", "max"].includes(raw) ? "high" : raw,
      bodyExtra: { ...llamaKvCache, temperature: 1.0, top_p: 0.95, chat_template_kwargs: { reasoning_effort: raw } },
      preserveReasoning: true,
      probeBodyExtra: { reasoning_effort: "none", chat_template_kwargs: { reasoning_effort: "none" } },
      probeMaxTokens: 512,
    };
  }
  if (modelId === "qwen-27b-gsq" || modelId === "qwen-27b-escha") {
    const reasoning = localQwenReasoning(requestedEffort || "none");
    return {
      effort: reasoning.effort,
      bodyExtra: { ...llamaKvCache, temperature: 0.6, top_p: 0.95, top_k: 40, chat_template_kwargs: reasoning.chat_template_kwargs },
      preserveReasoning: true,
      probeBodyExtra: { reasoning_effort: "medium", chat_template_kwargs: { enable_thinking: false, reasoning_effort: "medium" } },
      probeMaxTokens: 512,
    };
  }
  const effort = requestedEffort || (["nex-mini", "qwen-27b"].includes(modelId) && preference !== "speed" ? "medium" : "none");
  return {
    effort,
    bodyExtra: { ...llamaKvCache, temperature: modelId === "nex-mini" ? 0.7 : 0.6, top_p: 0.95, top_k: 40 },
    preserveReasoning: false,
    probeBodyExtra: { reasoning_effort: "medium", chat_template_kwargs: { enable_thinking: false, reasoning_effort: "medium" } },
    probeMaxTokens: 512,
  };
}

export type LocalPreference = "balanced" | "speed" | "quality";
export type LocalAcceleration = "none" | "mtp" | "dflash2" | "dspark";
export interface LocalSetupOptions { preference?: string; model?: string; quant?: string; acceleration?: string; context?: string | number; moeOffload?: boolean; }
export type LocalBackend = "metal" | "vulkan" | "cuda" | "rocm";
export interface LocalGpu {
  id: string;
  name: string;
  memory: number;
  freeMemory: number;
  backend: LocalBackend;
  vendor: "apple" | "nvidia" | "amd" | "intel" | "other";
  compute: number;
  uuid: string;
  gfx?: string;
}
export interface LocalHardware {
  platform: string;
  arch: string;
  memory: number;
  gpus: LocalGpu[];
}
export interface LocalPlan {
  version: 1;
  modelId: string;
  quant: string;
  runtime: "llama.cpp" | "vllm" | "escha";
  platform: string;
  arch: string;
  gpu: LocalGpu;
  context: number;
  preference: LocalPreference;
  acceleration: LocalAcceleration;
  accelerationTuned?: boolean;
  moeOffload?: boolean;
}
export interface LocalRecommendation {
  plan: LocalPlan;
  model: LocalModel;
  downloadBytes: number;
  vramBytes: number;
  reserveBytes: number;
  acceleratorReserveBytes: number;
  reason: string;
}
export type LocalProbe = (command: string, args: string[]) => Promise<string>;

export function localRoot(home = defaultHome()) { return path.join(home, "local-ai"); }
export function localModel(plan: LocalPlan): LocalModel {
  const model = LOCAL_MODELS.find(m => m.id === plan.modelId && m.quant === plan.quant && m.runtime === plan.runtime);
  if (!model) throw new Error("The saved local model is not in this version's reviewed catalog. Run betterwright --local again.");
  return model;
}
export function localModelDraft(model: LocalModel, acceleration: LocalAcceleration): LocalDraft | null {
  if (acceleration === "none") return null;
  return model.drafts?.[acceleration] || null;
}
export function localModelVramBytes(model: LocalModel): number {
  return model.files.reduce((sum, file) => sum + (file.role === "engram" ? 0 : file.bytes), 0);
}
export function localModelTotalBytes(model: LocalModel): number {
  return model.files.reduce((sum, file) => sum + file.bytes, 0);
}
export function localArtifactDirectory(baseDirectory: string, artifact: LocalArtifact): string {
  if (!artifact.subdirectory) return baseDirectory;
  if (!/^[a-zA-Z0-9_.-]+$/.test(artifact.subdirectory) || [".", ".."].includes(artifact.subdirectory)) {
    throw new Error("Invalid local AI artifact subdirectory.");
  }
  return path.join(baseDirectory, artifact.subdirectory);
}
export function localArtifactPath(plan: LocalPlan, artifact: LocalArtifact, home = defaultHome()): string {
  return path.join(localArtifactDirectory(modelDirectory(plan, home), artifact), artifact.name);
}
export function localPlanId(plan: LocalPlan) {
  // Free VRAM changes while a model is running; it is not a new installation.
  const model = localModel(plan);
  const identity = [plan.modelId, plan.quant, model.revision,
    plan.runtime, plan.platform, plan.arch, plan.gpu.id, plan.gpu.uuid, plan.context];
  if (plan.gpu.backend === "rocm") identity.push("rocm", plan.gpu.gfx || "");
  if (plan.moeOffload) identity.push("moe-offload");
  if (plan.acceleration !== "none") {
    const draft = localModelDraft(model, plan.acceleration);
    const token = plan.acceleration === "dflash2" && plan.modelId === "qwen-27b" && plan.runtime === "vllm"
      ? LOCAL_DFLASH2.revision : draft ? (draft.revision || model.revision) : "native";
    identity.push(plan.acceleration, token);
  }
  return createHash("sha256").update(JSON.stringify(identity)).digest("hex").slice(0, 24);
}
export function modelDirectory(plan: LocalPlan, home = defaultHome()) {
  const model = localModel(plan);
  return path.join(localRoot(home), "models", model.id, model.revision, model.quant);
}
export function draftDirectory(home = defaultHome()) { return path.join(localRoot(home), "drafts", "qwen-27b-dflash2", LOCAL_DFLASH2.revision); }
export function localInstallArtifacts(plan: LocalPlan, home = defaultHome()) {
  const model = localModel(plan);
  const base = modelDirectory(plan, home);
  const files = model.files.map(artifact => ({ artifact, directory: localArtifactDirectory(base, artifact) }));
  if (plan.acceleration === "dflash2" && plan.modelId === "qwen-27b" && plan.runtime === "vllm") {
    files.push(...LOCAL_DFLASH2.files.map(artifact => ({ artifact, directory: draftDirectory(home) })));
  } else {
    const draft = localModelDraft(model, plan.acceleration);
    if (draft) {
      const draftBase = plan.runtime === "vllm" && draft.repository
        ? path.join(base, `${plan.acceleration}-assistant`)
        : base;
      files.push(...draft.files.map(artifact => ({ artifact, directory: localArtifactDirectory(draftBase, artifact) })));
    }
  }
  return files;
}
export function writeLocalJson(file: string, value: UntrustedValue) {
  mkdirPrivate(path.dirname(file));
  const temporary = `${file}.${process.pid}.tmp`;
  writePrivate(temporary, `${JSON.stringify(value, null, 2)}\n`);
  fs.renameSync(temporary, file);
}

export function runLocalProbe(command: string, args: string[], env: NodeJS.ProcessEnv = process.env, timeoutMs = 20_000, maxBuffer = 2 * 1024 * 1024): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = execFile(command, args, { env, encoding: "utf8", timeout: timeoutMs, killSignal: "SIGKILL", maxBuffer, windowsHide: true },
      (error, stdout, stderr) => error ? reject(new Error(`${path.basename(command)} failed: ${String(stderr || error.message).slice(0, 1200)}`)) : resolve(`${stdout}\n${stderr}`));
    child.stdin?.end();
  });
}
function vendor(name: string): LocalGpu["vendor"] {
  if (/nvidia|geforce|quadro|tesla/i.test(name)) return "nvidia";
  if (/amd|radeon|instinct/i.test(name)) return "amd";
  if (/intel|arc\b/i.test(name)) return "intel";
  if (/apple/i.test(name)) return "apple";
  return "other";
}
export function parseNvidiaGpus(output: string): LocalGpu[] {
  return output.trim().split(/\r?\n/).flatMap(line => {
    const [index, name, total, free, compute, uuid] = line.split(",").map(s => s.trim());
    if (!name || !/^\d+$/.test(index) || !Number.isFinite(Number(total)) || !Number.isFinite(Number(free)) || !/^GPU-[\da-f-]+$/i.test(uuid || "")) return [];
    return [{ id: `CUDA${index}`, name, memory: Number(total) * 1024 ** 2, freeMemory: Number(free) * 1024 ** 2,
      backend: "cuda", vendor: "nvidia", compute: Number(compute) || 0, uuid } satisfies LocalGpu];
  });
}
export function parseLlamaDevices(output: string, native: LocalGpu[] = []): LocalGpu[] {
  const devices = output.split(/\r?\n/).flatMap(line => {
    const match = line.match(/^\s*((?:MTL|Metal|Vulkan|CUDA|ROCm|HIP)\d+):\s+(.+?)\s+\((\d+)\s+MiB,\s*(\d+)\s+MiB free\)/i);
    if (!match) return [];
    const [, id, name, total, free] = match;
    const backend = /^(MTL|Metal)/i.test(id) ? "metal" : /^(ROCm|HIP)/i.test(id) ? "rocm" : /^CUDA/i.test(id) ? "cuda" : "vulkan";
    return [{ id, name, memory: Number(total) * 1024 ** 2, freeMemory: Number(free) * 1024 ** 2,
      backend, vendor: backend === "rocm" ? "amd" : vendor(name), compute: 0, uuid: "" } satisfies LocalGpu];
  });
  return devices.map(device => {
    const normalize = (value: string) => value.toLowerCase().replace(/\s+oam$/, "");
    const matches = native.filter(g => normalize(g.name) === normalize(device.name));
    const amd = native.filter(g => g.vendor === "amd");
    // Kernel product names are optional. A sole ROCm device with matching
    // capacity can use the sole AMD kernel record; multiple devices stay
    // ambiguous instead of assuming DRM and HIP enumeration orders agree.
    const singleAmd = device.backend === "rocm" && amd.length === 1 && devices.filter(g => g.backend === "rocm").length === 1 &&
      Math.abs(amd[0].memory - device.memory) <= Math.max(64 * 1024 ** 2, amd[0].memory * 0.01) ? amd[0] : null;
    const physical = matches.length === 1 ? matches[0] : singleAmd;
    const commonGfx = device.backend === "rocm" && matches.length > 1 && matches.every(gpu => gpu.gfx && gpu.gfx === matches[0].gfx) ? matches[0].gfx : undefined;
    return { ...device, compute: physical?.compute || 0, uuid: physical?.uuid || "", gfx: physical?.gfx || commonGfx };
  });
}
/** Kernel-reported VRAM and PCI topology avoid the 32-bit AdapterRAM limit and
 * work before ROCm userspace is installed. Inaccessible container nodes are ignored. */
export function detectAmdGpus(drmRoot = "/sys/class/drm", kfdRoot = "/sys/class/kfd/kfd/topology/nodes"): LocalGpu[] {
  const architectures = new Map<string, string>();
  const entries = (directory: string) => { try { return fs.readdirSync(directory); } catch { return []; } };
  for (const node of entries(kfdRoot)) {
    try {
      const properties = fs.readFileSync(path.join(kfdRoot, node, "properties"), "utf8");
      const value = (key: string) => Number(properties.match(new RegExp(`^${key} (\\d+)$`, "m"))?.[1]);
      const target = value("gfx_target_version"), location = value("location_id"), domain = value("domain");
      if (value("vendor_id") !== 4098 || !Number.isSafeInteger(target) || target <= 0 || !Number.isSafeInteger(location) || !Number.isSafeInteger(domain)) continue;
      const pci = `${domain.toString(16).padStart(4, "0")}:${(location >> 8).toString(16).padStart(2, "0")}:${((location >> 3) & 31).toString(16).padStart(2, "0")}.${location & 7}`;
      architectures.set(pci, `gfx${Math.floor(target / 10000)}${(Math.floor(target / 100) % 100).toString(16)}${(target % 100).toString(16)}`);
    } catch { /* A container may expose only one of the host's KFD nodes. */ }
  }
  const gpus: LocalGpu[] = [];
  for (const name of entries(drmRoot).filter(entry => /^renderD\d+$/.test(entry)).sort()) {
    try {
      const directory = path.join(drmRoot, name, "device");
      const read = (file: string) => fs.readFileSync(path.join(directory, file), "utf8").trim();
      if (read("vendor") !== "0x1002") continue;
      const memory = Number(read("mem_info_vram_total")), used = Number(read("mem_info_vram_used"));
      if (!Number.isSafeInteger(memory) || memory <= 0 || !Number.isSafeInteger(used) || used < 0) continue;
      const pci = read("uevent").match(/^PCI_SLOT_NAME=(.+)$/m)?.[1] || "";
      let product = "AMD GPU"; try { product = read("product_name") || product; } catch { /* Product strings are optional. */ }
      gpus.push({ id: `ROCm${gpus.length}`, name: product, memory, freeMemory: Math.max(0, memory - used), backend: "rocm", vendor: "amd", compute: 0, uuid: "", gfx: architectures.get(pci) });
    } catch { /* Missing VRAM information must never become a guessed capacity. */ }
  }
  return gpus;
}
export async function detectLocalHardware({ probe = runLocalProbe, platform = process.platform, arch = process.arch,
  memory = os.totalmem() }: { probe?: LocalProbe; platform?: string; arch?: string; memory?: number } = {}): Promise<LocalHardware> {
  if (platform === "darwin" && arch === "arm64") {
    const name = (await probe("sysctl", ["-n", "machdep.cpu.brand_string"]).catch(() => "Apple Silicon")).trim();
    return { platform, arch, memory, gpus: [{ id: "Metal0", name, memory, freeMemory: memory,
      backend: "metal", vendor: "apple", compute: 0, uuid: "" }] };
  }
  const nvidia = await probe("nvidia-smi", ["--query-gpu=index,name,memory.total,memory.free,compute_cap,uuid", "--format=csv,noheader,nounits"]).catch(() => "");
  // Vulkan enumeration during setup covers Radeon, Arc and other discrete
  // GPUs. WMI AdapterRAM is a 32-bit field; never use it as a VRAM limit.
  return { platform, arch, memory, gpus: [...parseNvidiaGpus(nvidia), ...(platform === "linux" ? detectAmdGpus() : [])] };
}

export function recommendLocalModel(hardware: LocalHardware, options: LocalSetupOptions = {}): LocalRecommendation {
  const gpus = [...hardware.gpus].filter(gpu => gpu.memory > 8 * GIB).sort((a, b) => b.memory - a.memory);
  if (!gpus.length) return recommendOnGpu(hardware, options);
  let first: LocalRecommendation | null = null;
  let failure: Error | null = null;
  for (const gpu of gpus) {
    try {
      const candidate = recommendOnGpu({ ...hardware, gpus: [gpu] }, options);
      first ||= candidate;
      if (gpu.freeMemory >= candidate.vramBytes + candidate.acceleratorReserveBytes) return candidate;
    } catch (error) { failure ||= error; }
  }
  // Preserve a useful headroom error when all otherwise suitable GPUs are
  // busy; never lower the quant to squeeze onto an occupied accelerator.
  if (first) return first;
  throw failure || new Error("No reviewed local model fits the available GPUs.");
}

const KNOWN_MODEL_IDS = [...new Set(LOCAL_MODELS.map(m => m.id))];
const MOE_OFFLOAD_MODELS = new Set(["mistral-5-nano", "qwen4-35b", "inkling-2-mini"]);

export function isSupportedLocalHost(platform: string, arch: string): boolean {
  return (platform === "darwin" && arch === "arm64") ||
    (platform === "linux" && ["x64", "arm64"].includes(arch)) ||
    (platform === "win32" && arch === "x64");
}

function defaultModelForHardware(hardware: LocalHardware, gpu: LocalGpu, preference: LocalPreference): string {
  const apple = gpu.backend === "metal";
  const capacity = apple ? hardware.memory : gpu.memory;
  const rocm = gpu.backend === "rocm";
  // Large 64+ GiB discrete GPUs (H100/A100/RTX Pro 6000/H200/MI300X) and
  // 96+ GiB Apple Silicon fit Mistral 5 Nano (95.2B/6.7B MoE, native MXFP4).
  if ((apple ? capacity >= 90 * GIB && gpu.memory >= 64 * GIB : capacity >= 64 * GIB)) {
    return preference === "speed" ? "qwen4-35b" : "mistral-5-nano";
  }
  // 22-63 GiB discrete GPUs (RTX 4090/3090/A10G/7900 XTX/5090/6000 Ada/L40S)
  // and 32-64 GiB Apple Silicon: Muse Glimmer 1.5 30B with DFlash2 for
  // balanced/quality, or Qwen4-35B-A3B (3B active MoE) for speed or ROCm.
  if (apple ? capacity >= 30 * GIB && gpu.memory >= 22 * GIB : capacity >= 22 * GIB) {
    if (rocm) return "qwen4-35b";
    if (preference === "speed" && hardware.memory >= 16 * GIB) return "qwen4-35b";
    return "muse-glimmer-1.5";
  }
  // 16 GiB discrete GPUs (RTX 4080/AMD 16GB/Arc 16GB) and 24 GiB Apple Silicon:
  // Inkling 2 Mini (26B looped MoE with DSpark) fits cleanly inside 12 GiB.
  if (apple ? capacity >= 22 * GIB && gpu.memory >= 16 * GIB : capacity >= 15.5 * GIB) {
    return "inkling-2-mini";
  }
  return "ornith-9b";
}

function recommendOnGpu(hardware: LocalHardware, options: LocalSetupOptions): LocalRecommendation {
  const rawPreference = options.preference || "balanced";
  if (!["balanced", "speed", "quality"].includes(rawPreference)) throw new Error("--preference must be balanced, speed, or quality.");
  const preference: LocalPreference = rawPreference === "quality" ? "quality" : rawPreference === "speed" ? "speed" : "balanced";
  if (options.acceleration && !["auto", "none", "mtp", "dflash2", "dspark"].includes(options.acceleration)) {
    throw new Error("--acceleration must be auto, none, mtp, dflash2, or dspark.");
  }
  let explicitContext: number | undefined;
  if (options.context !== undefined) {
    const parsed = Number(options.context);
    if (!Number.isSafeInteger(parsed) || !VALID_CONTEXTS.includes(parsed)) {
      throw new Error("--context must be 32768, 65536, or 131072.");
    }
    explicitContext = parsed;
  }
  if (hardware.memory <= 8 * GIB) throw new Error("Local AI needs more than 8 GB of system memory. No model is recommended for this hardware.");
  if (!isSupportedLocalHost(hardware.platform, hardware.arch)) {
    throw new Error("Automatic local AI setup supports Apple Silicon, Linux x64/ARM64, and Windows x64 with an accelerated GPU runtime.");
  }
  const gpu = [...hardware.gpus].filter(g => g.memory > 8 * GIB).sort((a, b) => b.memory - a.memory)[0];
  if (!gpu) throw new Error("No supported GPU with more than 8 GB of usable memory was detected. Run betterwright --local to probe Metal/Vulkan, or check your GPU driver. No small CPU model will be installed.");
  const apple = gpu.backend === "metal";
  const capacity = apple ? hardware.memory : gpu.memory;
  const cudaQuality = hardware.platform === "linux" && hardware.arch === "x64" && gpu.vendor === "nvidia" && gpu.uuid &&
    ((gpu.compute >= 10 && capacity >= 30 * GIB) || (gpu.compute >= 8.9 && capacity >= 44 * GIB));
  const id = options.model || defaultModelForHardware(hardware, gpu, preference);
  if (!KNOWN_MODEL_IDS.includes(id)) {
    throw new Error(`--model must be one of: ${KNOWN_MODEL_IDS.join(", ")}.`);
  }
  const moeOffload = Boolean(options.moeOffload);
  if (moeOffload) {
    if (!MOE_OFFLOAD_MODELS.has(id)) {
      throw new Error("--moe-offload is supported only for llama.cpp MoE models (mistral-5-nano, qwen4-35b, inkling-2-mini).");
    }
    if (apple) {
      throw new Error("--moe-offload is for discrete GPUs with host RAM; Apple Silicon already uses unified memory.");
    }
    if (capacity < 22 * GIB || hardware.memory < 64 * GIB) {
      throw new Error("--moe-offload requires at least 22 GiB of discrete GPU VRAM and 64 GiB of system RAM.");
    }
  }
  if (id === "muse-glimmer-1.5" && gpu.backend === "rocm") {
    throw new Error("Muse Glimmer 1.5 vision requires llama.cpp b13583 (CUDA, Metal, or Vulkan). Linux ROCm uses b13468; choose qwen4-35b or mistral-5-nano on ROCm, or use Vulkan.");
  }
  if (id === "muse-glimmer-1.5-nvfp4" && !(hardware.platform === "linux" && hardware.arch === "x64" && gpu.vendor === "nvidia" && gpu.uuid && gpu.compute >= 10 && capacity >= 22 * GIB)) {
    throw new Error("Muse Glimmer 1.5 NVFP4 (vLLM) requires Linux x64 and an NVIDIA Blackwell GPU (SM 10.0+) with at least 24 GB VRAM. Use --model muse-glimmer-1.5 (GGUF) on other GPUs.");
  }
  if (id === "qwen-27b" && !cudaQuality) {
    throw new Error("The reviewed Qwen 27B NVFP4/FP8 runtime needs Linux x64 and a supported NVIDIA GPU (32 GB Blackwell, or 48 GB+ with FP8 support). Use muse-glimmer-1.5 or qwen4-35b on this platform, or run setup inside GPU-enabled WSL2.");
  }
  if (id === "qwen-27b-escha" && !(hardware.platform === "linux" && hardware.arch === "x64" && gpu.backend === "cuda" && gpu.vendor === "nvidia" && gpu.compute >= 8 && gpu.uuid && capacity >= ESCHA_MIN_MEMORY)) {
    throw new Error("Escha vision requires Linux x64, an NVIDIA Ampere-or-newer GPU, and at least 23.75 GiB reported VRAM for its measured footprint plus headroom. Use muse-glimmer-1.5 or qwen-27b-gsq on smaller 24 GB cards, or inkling-2-mini/ornith-9b on 16 GB cards.");
  }
  if (id === "qwen-27b-gsq" && capacity < (apple ? 30 : 22) * GIB) {
    throw new Error("GSQ IQ3_S reserves a long context on nominal 24 GB+ GPUs or 32 GB+ Apple Silicon. Use inkling-2-mini or ornith-9b on 16 GB hardware.");
  }
  // Reserve OS/browser memory on unified-memory machines as well as the
  // model's KV cache and compute workspace. Discrete VRAM is never summed.
  const budget = apple ? Math.min(capacity - Math.max(4 * GIB, capacity * 0.25), gpu.memory) - (id === "qwen-27b-gsq" ? 6 : capacity >= 48 * GIB ? 4 : 2) * GIB : capacity - 4 * GIB;
  const reserve = capacity - budget;
  const weightBudget = moeOffload ? Math.max(budget, hardware.memory - 16 * GIB) : budget;
  const maxBits = preference === "speed" ? 4 : preference === "quality" || capacity >= 90 * GIB ? 8 : 6;
  let candidates = LOCAL_MODELS.filter(m => m.id === id && (m.bits >= 3 || m.id === "qwen-27b-escha"));
  if (options.quant) {
    candidates = candidates.filter(m => m.quant.toLowerCase() === options.quant.toLowerCase());
    if (!candidates.length) {
      const supported = [...new Set(LOCAL_MODELS.map(m => m.quant))].join(", ");
      throw new Error(`That quant is not in the reviewed catalog. Supported quants are ${supported}.`);
    }
  } else if (id === "qwen-27b") {
    candidates = candidates.filter(m => m.quant === (gpu.compute >= 10 ? "NVFP4" : "FP8"));
  } else candidates = candidates.filter(m => m.bits <= maxBits);
  if (gpu.compute < 10) candidates = candidates.filter(m => m.quant !== "NVFP4");
  const model = candidates.filter(m => localModelVramBytes(m) <= weightBudget)
    .sort((a, b) => b.bits - a.bits)[0];
  if (!model) throw new Error("No reviewed quant of that model fits with browser and context-cache headroom. Choose a smaller model (inkling-2-mini or ornith-9b), pass --moe-offload on 64 GB+ host RAM for MoE models, close GPU-heavy applications, or use hardware with more memory.");
  const rawVramModelBytes = localModelVramBytes(model);
  const vramModelBytes = moeOffload && rawVramModelBytes > budget
    ? Math.min(rawVramModelBytes, Math.max(14 * GIB, capacity - 6 * GIB))
    : rawVramModelBytes;
  const totalModelBytes = localModelTotalBytes(model);
  // On-disk Escha weights are much smaller than the live model plus KV/MTP
  // workspace. Setup's free-memory gate must cover the measured live footprint.
  const runtimeReserve = model.id === "qwen-27b-escha" ? Math.max(reserve, ESCHA_MIN_MEMORY - vramModelBytes) : reserve;

  const vllmDflashBytes = LOCAL_DFLASH2.files.reduce((n, f) => n + f.bytes, 0);
  const vllmDflashFits = model.id === "qwen-27b" && model.runtime === "vllm" && vramModelBytes + vllmDflashBytes + 2 * GIB <= budget;
  const draftFit = (mode: "mtp" | "dflash2" | "dspark") => {
    const draft = localModelDraft(model, mode);
    if (!draft) return null;
    const bytes = draft.files.reduce((sum, file) => sum + file.bytes, 0);
    const extra = draft.workspaceBytes || 0;
    return { draft, bytes, extra, fits: vramModelBytes + bytes + extra <= budget };
  };
  const dflash2Draft = draftFit("dflash2");
  const dsparkDraft = draftFit("dspark");
  const mtpDraft = draftFit("mtp");

  let acceleration: LocalAcceleration = "none";
  if (vllmDflashFits && capacity >= 44 * GIB) acceleration = "dflash2";
  else if (dflash2Draft?.fits) acceleration = "dflash2";
  else if (dsparkDraft?.fits) acceleration = "dspark";
  else if (mtpDraft ? mtpDraft.fits : model.mtp) acceleration = "mtp";

  if (options.acceleration && options.acceleration !== "auto") {
    if (options.acceleration === "mtp") {
      if (!model.mtp) throw new Error("This checkpoint does not publish MTP weights. Choose auto or none; a config field alone is not an MTP head.");
      if (mtpDraft && !mtpDraft.fits) throw new Error("The MTP sidecar draft does not fit alongside this quant and context headroom. Choose auto, none, or a smaller quant.");
      acceleration = "mtp";
    } else if (options.acceleration === "dflash2") {
      if (model.id === "qwen-27b" && model.runtime === "vllm") {
        if (!vllmDflashFits) throw new Error("DFlash2 needs the reviewed Qwen 27B vLLM target and enough memory for its BF16 drafter plus extra workspace.");
      } else if (!dflash2Draft?.fits) {
        throw new Error(dflash2Draft ? "The DFlash2 drafter does not fit with context headroom on this GPU. Choose auto, none, or a smaller quant." : "DFlash2 needs a model with a reviewed DFlash2 drafter (muse-glimmer-1.5, qwen4-35b, or Qwen 27B vLLM).");
      }
      acceleration = "dflash2";
    } else if (options.acceleration === "dspark") {
      if (!dsparkDraft?.fits) {
        throw new Error(dsparkDraft ? "The DSpark drafter does not fit with context headroom on this GPU. Choose auto or none." : "DSpark needs a model with a reviewed DSpark drafter (inkling-2-mini).");
      }
      acceleration = "dspark";
    } else {
      acceleration = "none";
    }
  }

  const maxModelContext = model.maxContext || 65536;
  if (explicitContext !== undefined && explicitContext > maxModelContext) {
    throw new Error(`${model.name} supports up to ${maxModelContext.toLocaleString()} tokens in this managed catalog.`);
  }
  const context = explicitContext ?? (
    maxModelContext >= 131072 && (apple ? capacity >= 60 * GIB : capacity >= 44 * GIB) ? 131072 :
    id === "qwen-27b-gsq" || id === "qwen-27b-escha" || capacity >= 48 * GIB || (maxModelContext >= 131072 && (apple ? capacity >= 30 * GIB : capacity >= 15.5 * GIB)) ? 65536 : 32768
  );
  const activeModelDraft = localModelDraft(model, acceleration);
  const activeDraft = acceleration === "dflash2" && model.id === "qwen-27b" && model.runtime === "vllm"
    ? { bytes: vllmDflashBytes, extra: 2 * GIB, label: "DFlash2 with a pinned BF16 drafter and 2 GiB extra workspace." }
    : activeModelDraft
      ? { bytes: activeModelDraft.files.reduce((sum, f) => sum + f.bytes, 0),
          extra: activeModelDraft.workspaceBytes || 0,
          label: `${acceleration === "dflash2" ? "DFlash2" : acceleration === "dspark" ? "DSpark" : "MTP"} sidecar draft enabled.` }
      : { bytes: 0, extra: 0, label: acceleration === "mtp" ? "Native MTP heads enabled; no separate draft download." : "Ordinary decoding selected." };

  const hasEngram = model.files.some(file => file.role === "engram");
  const plan: LocalPlan = { version: 1, modelId: model.id, quant: model.quant, runtime: model.runtime, platform: hardware.platform,
    arch: hardware.arch, gpu, context, acceleration, preference };
  if (moeOffload) plan.moeOffload = true;
  return {
    plan, model,
    downloadBytes: totalModelBytes + activeDraft.bytes,
    vramBytes: vramModelBytes + activeDraft.bytes,
    reserveBytes: runtimeReserve + activeDraft.extra,
    acceleratorReserveBytes: (apple ? gpu.memory - budget : runtimeReserve) + activeDraft.extra,
    reason: `${gpu.name}: ${model.quant} preserves quality while reserving ${(runtimeReserve / GIB).toFixed(1)} GiB for ${Math.round(context / 1024)}K context, runtime${apple ? ", browser and macOS" : " workspace"}${hasEngram ? " (n-gram table lazy-mapped off VRAM)" : ""}${moeOffload ? " (MoE experts cached in host RAM via --moe-cache-fit)" : ""}. ${activeDraft.label}`.trim(),
  };
}

export interface LocalCatalogEntrySummary {
  id: string;
  name: string;
  runtime: LocalModel["runtime"];
  quants: string[];
  accelerations: LocalAcceleration[];
  maxContext: number;
  recommended: boolean;
  fits: boolean;
  fitQuant: string | null;
  vramGiB: number | null;
  downloadGiB: number | null;
  note?: string;
}

export function localCatalogSummary(hardware: LocalHardware): LocalCatalogEntrySummary[] {
  let defaultId = "";
  try { defaultId = recommendLocalModel(hardware).model.id; } catch { /* Hardware below floor still lists catalog. */ }
  return KNOWN_MODEL_IDS.map(id => {
    const variants = LOCAL_MODELS.filter(m => m.id === id);
    const first = variants[0];
    const accelerations = new Set<LocalAcceleration>(["none"]);
    for (const variant of variants) {
      if (variant.mtp) accelerations.add("mtp");
      if (variant.id === "qwen-27b" && variant.runtime === "vllm") accelerations.add("dflash2");
      if (variant.drafts?.mtp) accelerations.add("mtp");
      if (variant.drafts?.dflash2) accelerations.add("dflash2");
      if (variant.drafts?.dspark) accelerations.add("dspark");
    }
    let rec: LocalRecommendation | null = null;
    let note: string | undefined;
    try { rec = recommendLocalModel(hardware, { model: id }); }
    catch (error) { note = error instanceof Error ? error.message : String(error); }
    const entry: LocalCatalogEntrySummary = {
      id,
      name: first.name,
      runtime: first.runtime,
      quants: variants.map(v => v.quant),
      accelerations: [...accelerations],
      maxContext: Math.max(...variants.map(v => v.maxContext || 65536)),
      recommended: id === defaultId,
      fits: Boolean(rec),
      fitQuant: rec ? rec.model.quant : null,
      vramGiB: rec ? Number((rec.vramBytes / GIB).toFixed(2)) : null,
      downloadGiB: rec ? Number((rec.downloadBytes / GIB).toFixed(2)) : null,
    };
    if (note) entry.note = note;
    return entry;
  });
}

export function decodeLocalPlan(value: UntrustedValue): LocalPlan {
  const get = (key: string) => untrustedField(value, key);
  const gpu = get("gpu");
  const field = (key: string) => untrustedField(gpu, key);
  const model = LOCAL_MODELS.find(m => m.id === get("modelId") && m.quant === get("quant") && m.runtime === get("runtime"));
  const platform = get("platform"), arch = get("arch"), context = get("context"), preference = get("preference");
  const acceleration = get("acceleration") ?? "none";
  const id = field("id"), name = field("name"), memory = field("memory"), freeMemory = field("freeMemory"), backend = field("backend"), gpuVendor = field("vendor"), compute = field("compute"), uuid = field("uuid");
  const gfx = field("gfx");
  const moeOffload = get("moeOffload");
  const maxContext = model?.maxContext || 65536;
  const supportsDflash2 = Boolean(model && ((model.id === "qwen-27b" && model.runtime === "vllm") || model.drafts?.dflash2));
  const supportsDspark = Boolean(model?.drafts?.dspark);
  if (get("version") !== 1 || !model || !isString(platform) || !isString(arch) || !["linux", "win32", "darwin"].includes(platform) || !["arm64", "x64"].includes(arch) ||
    !isNumber(context) || !VALID_CONTEXTS.includes(context) || context > maxContext || !["balanced", "speed", "quality"].includes(String(preference)) ||
    !["none", "mtp", "dflash2", "dspark"].includes(String(acceleration)) ||
    (acceleration === "mtp" && !model.mtp) ||
    (acceleration === "dflash2" && !supportsDflash2) ||
    (acceleration === "dspark" && !supportsDspark) ||
    (moeOffload !== undefined && moeOffload !== false && (moeOffload !== true || model.runtime !== "llama.cpp" || !MOE_OFFLOAD_MODELS.has(model.id) || backend === "metal" || Number(memory) < 22 * GIB)) ||
    !isString(id) || !/^(MTL|Metal|Vulkan|CUDA|ROCm|HIP)\d+$/.test(id) || !isString(name) || name.length > 200 ||
    !isNumber(memory) || !Number.isFinite(memory) || memory <= 8 * GIB || !isNumber(freeMemory) || !Number.isFinite(freeMemory) || freeMemory < 0 ||
    !["metal", "vulkan", "cuda", "rocm"].includes(String(backend)) || !isNumber(compute) || !Number.isFinite(compute) || !isString(uuid) || (uuid !== "" && !/^GPU-[\da-f-]+$/i.test(uuid)) ||
    (gfx !== undefined && (!isString(gfx) || !/^gfx[\da-f]{3,4}$/.test(gfx))) ||
    (backend === "rocm" && (platform !== "linux" || arch !== "x64" || gpuVendor !== "amd" || !isString(gfx) || model.id === "muse-glimmer-1.5"))) {
    throw new Error("Invalid saved local AI configuration. Run betterwright --local to repair it.");
  }
  const plan: LocalPlan = { version: 1, modelId: model.id, quant: model.quant, runtime: model.runtime, platform, arch, context,
    acceleration: acceleration === "dflash2" ? "dflash2" : acceleration === "dspark" ? "dspark" : acceleration === "mtp" ? "mtp" : "none",
    preference: preference === "quality" ? "quality" : preference === "speed" ? "speed" : "balanced",
    gpu: { id, name, memory, freeMemory, backend: backend === "metal" ? "metal" : backend === "cuda" ? "cuda" : backend === "rocm" ? "rocm" : "vulkan",
      vendor: gpuVendor === "apple" ? "apple" : gpuVendor === "nvidia" ? "nvidia" : gpuVendor === "amd" ? "amd" : gpuVendor === "intel" ? "intel" : "other", compute, uuid } };
  if (model.runtime === "escha" && !(platform === "linux" && arch === "x64" && backend === "cuda" && gpuVendor === "nvidia" && compute >= 8 && memory >= ESCHA_MIN_MEMORY && uuid)) {
    throw new Error("Invalid Escha hardware configuration. Run betterwright --local to repair it.");
  }
  if (model.id === "muse-glimmer-1.5-nvfp4" && !(platform === "linux" && arch === "x64" && gpuVendor === "nvidia" && compute >= 10 && memory >= 22 * GIB && uuid)) {
    throw new Error("Invalid Muse Glimmer NVFP4 hardware configuration. Run betterwright --local to repair it.");
  }
  // Metal reports its working-set limit, not total unified memory. Validate
  // weights plus the same long-context reserve used by the recommender.
  const gsqMinimum = backend === "metal" ? localModelVramBytes(model) + 6 * GIB : 22 * GIB;
  if (model.id === "qwen-27b-gsq" && memory < gsqMinimum) {
    throw new Error("GSQ requires long-context memory headroom. Run betterwright --local to repair it.");
  }
  if (isString(gfx)) plan.gpu.gfx = gfx;
  if (get("accelerationTuned") === true) plan.accelerationTuned = true;
  if (moeOffload === true) plan.moeOffload = true;
  return plan;
}
export function readLocalPlan(home = defaultHome()): LocalPlan | null {
  const file = path.join(localRoot(home), "selection.json");
  if (!fs.existsSync(file)) return null;
  try { return decodeLocalPlan(JSON.parse(fs.readFileSync(file, "utf8"))); }
  catch { throw new Error("Cannot read the saved local AI selection. Run betterwright --local to repair it."); }
}
export function hasLocalSelection(home = defaultHome()): boolean {
  return fs.existsSync(path.join(localRoot(home), "selection.json"));
}

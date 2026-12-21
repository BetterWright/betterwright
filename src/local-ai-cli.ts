import fs from "node:fs";
import path from "node:path";

import { flagValue, positionalArgs } from "./cli-flags.js";
import { defaultHome } from "./home.js";
import { decodeLocalPlan, detectLocalHardware, draftDirectory, GIB, hasLocalSelection, isSupportedLocalHost, type LocalPlan, type LocalSetupOptions, localCatalogSummary, localInstallArtifacts, localModel, localModelDraft, localModelRequestProfile, localModelVramBytes, localPlanId, localRoot, modelDirectory, parseLlamaDevices, readLocalPlan, recommendLocalModel,
  runLocalProbe, writeLocalJson } from "./local-ai.js";
import { checkLocalDisk, downloadLocalArtifact, hasReadyLocalInstallation, installLlamaRuntime, installLocalRuntime, LOCAL_ROCM_ARCHIVES, type LocalLog, llamaRuntimeEnvironment, localRuntimeEnvironment, localRuntimeExecutable, runtimeDirectory, verifyLocalArtifact, withLocalLock } from "./local-ai-install.js";
import { configuredLocalConnection, ensureLocalService, type LocalConnection, localServerArguments, localServiceStatus, stopLocalService, stopLocalServiceIfOwned } from "./local-ai-service.js";
import { isNumber, isString, type UntrustedValue, untrustedField } from "./untrusted-value.js";

// A synthetic red image, no browser/profile input. The model must see the
// image and return a parsed tool call before setup becomes the default.
const PROBE_IMAGE = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAABwAAAAcCAIAAAD9b0jDAAAAJUlEQVR4nGP4z8BAdUR9E0cNHTV01NBRQ0cNHTV01NBRQweloQAOyg0e8L+IEAAAAABJRU5ErkJggg==";
export async function verifyLocalModel(connection: LocalConnection, fetchImpl: typeof fetch = fetch) {
  const marker = "local-setup-check";
  const profile = localModelRequestProfile(connection.modelId || "");
  const response = await fetchImpl(`${connection.baseURL}/chat/completions`, {
    method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${connection.apiKey}` }, redirect: "error", signal: AbortSignal.timeout(180_000),
    body: JSON.stringify({ model: connection.model, temperature: 0, max_tokens: profile.probeMaxTokens, ...profile.probeBodyExtra,
      messages: [{ role: "user", content: [{ type: "text", text: `Use the betterwright_probe tool to report the single solid color of this image. Copy marker '${marker}' into the call. Do not answer in prose.` },
        { type: "image_url", image_url: { url: PROBE_IMAGE } }] }],
      tools: [{ type: "function", function: { name: "betterwright_probe", description: "Report the observed image color and the supplied marker.",
        parameters: { type: "object", properties: { color: { type: "string", enum: ["red", "green", "blue", "white", "black"] }, marker: { type: "string" } }, required: ["color", "marker"] } } }], tool_choice: "auto" }),
  });
  if (!response.ok) throw new Error(`The local runtime failed its vision/tool-call check (HTTP ${response.status}). No harness default was changed.`);
  const body: UntrustedValue = await response.json();
  const choices = untrustedField(body, "choices");
  const message = Array.isArray(choices) ? untrustedField(choices[0], "message") : null;
  const calls = untrustedField(message, "tool_calls");
  const matched = Array.isArray(calls) && calls.some(call => {
    const fn = untrustedField(call, "function");
    if (untrustedField(fn, "name") !== "betterwright_probe") return false;
    const args = untrustedField(fn, "arguments");
    if (!isString(args)) return false;
    try { const parsed: UntrustedValue = JSON.parse(args); return untrustedField(parsed, "color") === "red" && untrustedField(parsed, "marker") === marker; } catch { return false; }
  });
  if (!matched) throw new Error("The local model did not complete the image-and-tool-call check. No harness default was changed. See local-ai/runtime.log.");
}

/** Short, synthetic browser/code-like turns. Compare both modes on this host. */
export async function benchmarkLocalModel(connection: LocalConnection, fetchImpl: typeof fetch = fetch): Promise<number> {
  const profile = localModelRequestProfile(connection.modelId || "");
  const prompts = ["Reply with OK.",
    "Return JSON with an array of 12 objects, each with id (1 through 12), label (item followed by id), and selected (true for even ids). No prose.",
    "Write JavaScript selectEnabled(records) that returns sorted ids of records where enabled is true. Include six assert examples.",
    "Write a browser test plan for adding two cart items, removing one, changing quantity, checking total, and cancelling checkout. Include expected results."];
  const rates: number[] = [];
  for (const [i, prompt] of prompts.entries()) {
    const start = performance.now();
    const response = await fetchImpl(`${connection.baseURL}/chat/completions`, {
      method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${connection.apiKey}` }, redirect: "error", signal: AbortSignal.timeout(120_000),
      body: JSON.stringify({ model: connection.model, temperature: 0, max_tokens: i ? 128 : 8, ...profile.probeBodyExtra, messages: [{ role: "user", content: prompt }] }),
    });
    const body: UntrustedValue = await response.json();
    const tokens = untrustedField(untrustedField(body, "usage"), "completion_tokens");
    if (!response.ok || !isNumber(tokens) || tokens <= 0) throw new Error("The local acceleration speed check did not receive a valid completion.");
    if (i) rates.push(tokens * 1000 / Math.max(1, performance.now() - start));
  }
  return rates.reduce((sum, rate) => sum + rate, 0) / rates.length;
}

export interface LocalSetupDependencies {
  detect?: typeof detectLocalHardware;
  installLlama?: typeof installLlamaRuntime;
  installRuntime?: typeof installLocalRuntime;
  download?: typeof downloadLocalArtifact;
  probe?: typeof runLocalProbe;
  connect?: typeof ensureLocalService;
  verify?: typeof verifyLocalModel;
  status?: typeof localServiceStatus;
  stop?: typeof stopLocalServiceIfOwned;
  disk?: typeof checkLocalDisk;
  benchmark?: typeof benchmarkLocalModel;
}
export async function setupLocalAI(options: LocalSetupOptions, home = defaultHome(), log: LocalLog = console.log, dependencies: LocalSetupDependencies = {}) {
  const detect = dependencies.detect || detectLocalHardware, probe = dependencies.probe || runLocalProbe;
  const installLlama = dependencies.installLlama || installLlamaRuntime, installRuntime = dependencies.installRuntime || installLocalRuntime;
  const connect = dependencies.connect || ensureLocalService, verify = dependencies.verify || verifyLocalModel;
  const benchmark = dependencies.benchmark || benchmarkLocalModel;
  const status = dependencies.status || localServiceStatus, stop = dependencies.stop || stopLocalServiceIfOwned;
  return withLocalLock(home, "setup", async () => {
    const attempt = async (options: LocalSetupOptions, allowFallback: boolean): Promise<ReturnType<typeof recommendLocalModel>> => {
      const previouslyConfigured = hasLocalSelection(home);
      const running = await status(home);
      if (running.error) throw new Error(running.error);
      let managedPlan = null;
      try { const saved = readLocalPlan(home); if (saved && running.ready && running.planId === localPlanId(saved)) managedPlan = saved; } catch { /* Setup can repair invalid selections. */ }
      const accountForManagedWeights = (hardware: Awaited<ReturnType<typeof detect>>) => ({ ...hardware, gpus: hardware.gpus.map(gpu =>
        managedPlan && (gpu.uuid ? gpu.uuid === managedPlan.gpu.uuid : gpu.id === managedPlan.gpu.id)
          ? { ...gpu, freeMemory: gpu.memory } : gpu) });
      let hardware = accountForManagedWeights(await detect());
      if (hardware.memory <= 8 * GIB || !isSupportedLocalHost(hardware.platform, hardware.arch)) {
        recommendLocalModel(hardware, options); // Fail before installing even a small runtime.
      }
      const native = hardware.gpus;
      const provisional = native.some(g => g.memory > 8 * GIB) ? recommendLocalModel(hardware, options) : null;
      if (!provisional || provisional.plan.runtime === "llama.cpp") {
        log("Checking the accelerated runtime before downloading model weights…");
        const preferred = provisional?.plan.gpu;
        const amd = preferred?.vendor === "amd" && preferred.gfx && hardware.arch === "x64" && LOCAL_ROCM_ARCHIVES[preferred.gfx] ? preferred : null;
        const backends = hardware.platform === "darwin" ? ["metal"] : preferred?.vendor === "nvidia" && preferred.compute >= 7.5 ? ["cuda", "vulkan"] : hardware.platform === "linux" && amd ? ["rocm", "vulkan"] : ["vulkan"];
        let devices: ReturnType<typeof parseLlamaDevices> = [];
        for (const [index, backend] of backends.entries()) {
          try {
            const executable = await installLlama(hardware.platform, backend, home, log, amd?.gfx, hardware.arch);
            const output = await probe(executable, ["--list-devices"], llamaRuntimeEnvironment(hardware.platform, home, backend, amd?.gfx, hardware.arch));
            devices = parseLlamaDevices(output, native);
            if (backend === "rocm") devices = devices.filter(gpu => gpu.backend === "rocm" && gpu.gfx === amd?.gfx && LOCAL_ROCM_ARCHIVES[gpu.gfx || ""]);
            if (!devices.length) throw new Error(`The runtime found no accelerated GPU with matching architecture information. Check your GPU driver; no model weights were downloaded. ${output.trim().slice(0, 1800)}`);
            break;
          } catch (error) {
            log(`${backend.toUpperCase()} runtime check failed: ${error instanceof Error ? error.message : String(error)}`);
            if (index === backends.length - 1) throw error;
            log(`Checking ${backends[index + 1]} acceleration as a fallback.`);
          }
        }
        hardware = accountForManagedWeights({ ...hardware, gpus: devices });
        if (!hardware.gpus.length) throw new Error("The runtime found no accelerated GPU. Install a working GPU driver and rerun betterwright --local; no model weights were downloaded.");
      }
      const recommendation = recommendLocalModel(hardware, options);
      let { plan } = recommendation;
      const { model } = recommendation;
      const automatic = !options.acceleration || options.acceleration === "auto";
      try {
        const saved = readLocalPlan(home);
        if (automatic && saved?.accelerationTuned && modelDirectory(saved, home) === modelDirectory(plan, home) &&
          saved.context === plan.context && saved.platform === plan.platform && saved.gpu.id === plan.gpu.id && saved.gpu.uuid === plan.gpu.uuid) {
          plan = { ...plan, acceleration: saved.acceleration, accelerationTuned: true };
        }
      } catch { /* Invalid selections remain repairable by setup. */ }
      const updateRecommendation = () => {
        const draftExtra = (candidate: typeof plan) => {
          if (candidate.acceleration === "dflash2" && candidate.modelId === "qwen-27b" && candidate.runtime === "vllm") return 2 * GIB;
          return localModelDraft(model, candidate.acceleration)?.workspaceBytes || 0;
        };
        const delta = draftExtra(plan) - draftExtra(recommendation.plan);
        recommendation.reserveBytes += delta;
        recommendation.acceleratorReserveBytes += delta;
        recommendation.plan = plan;
        const artifacts = localInstallArtifacts(plan, home);
        recommendation.downloadBytes = artifacts.reduce((sum, item) => sum + item.artifact.bytes, 0);
        const draftBytes = recommendation.downloadBytes - model.files.reduce((sum, f) => sum + f.bytes, 0);
        const rawVram = localModelVramBytes(model);
        const gpuBudget = plan.gpu.memory - 4 * GIB;
        const effectiveModelVram = plan.moeOffload && rawVram > gpuBudget
          ? Math.min(rawVram, Math.max(14 * GIB, plan.gpu.memory - 6 * GIB))
          : rawVram;
        recommendation.vramBytes = effectiveModelVram + Math.max(0, draftBytes);
        if (plan.accelerationTuned) recommendation.reason = `The saved speed check on this hardware selected ${plan.acceleration}. Model quality and the reserved memory budget are unchanged.`;
      };
      updateRecommendation();
      log(`Hardware: ${plan.gpu.name} (${(plan.gpu.memory / GIB).toFixed(1)} GiB accelerator memory)`);
      log(`Model: ${model.name} · ${model.quant} · ${plan.runtime} · ${plan.context.toLocaleString()} token context`);
      log(`Acceleration: ${plan.acceleration}`);
      log(`Source: ${model.repository}@${model.revision.slice(0, 12)}`);
      const vramNote = recommendation.vramBytes < recommendation.downloadBytes ? ` (${(recommendation.vramBytes / GIB).toFixed(2)} GiB in VRAM; n-gram table lazy-mapped)` : "";
      log(`Model download: ${(recommendation.downloadBytes / GIB).toFixed(2)} GiB including vision support${vramNote}`);
      log(recommendation.reason);
      if (running.running && running.planId !== localPlanId(plan)) throw new Error("Another local model is running. Run betterwright local stop, then repeat setup to change models.");
      if (!running.running && plan.gpu.freeMemory < recommendation.vramBytes + recommendation.acceleratorReserveBytes) throw new Error("There is not enough free accelerator memory for the selected model and context. Close GPU-heavy applications and retry; the recommendation will not silently drop to a lower-quality model.");
      try {
        await (dependencies.disk || checkLocalDisk)(plan, home);
        const executable = await installRuntime(plan, home, log);
        if (plan.runtime === "vllm") {
          // Validate both CUDA and the pinned runtime's real argument parser
          // before spending bandwidth on weights. Request logging defaults off.
          const preflight = "import json,sys,torch; from vllm.entrypoints.launchers.cli_args import make_arg_parser,validate_parsed_serve_args; from vllm.utils.argparse_utils import FlexibleArgumentParser; args=make_arg_parser(FlexibleArgumentParser()).parse_args(json.loads(sys.argv[1])); validate_parsed_serve_args(args); assert not args.enable_log_requests, 'Request logging must be disabled'; assert torch.cuda.is_available(), 'CUDA driver/runtime is unavailable'; from triton.backends.nvidia.driver import CudaUtils; CudaUtils(); print(torch.cuda.get_device_name(0))";
          await probe(path.join(path.dirname(executable), "python"), ["-c", preflight, JSON.stringify(localServerArguments(plan, 8000, home).slice(1))], { ...localRuntimeEnvironment(plan, home), CUDA_VISIBLE_DEVICES: plan.gpu.uuid }, 120_000);
        }
      } catch (error) {
        const automaticModel = !options.model && !options.quant && (!options.acceleration || ["auto", "none"].includes(options.acceleration));
        if (allowFallback && automaticModel && plan.runtime !== "llama.cpp" && !running.running) {
          log(`The preferred ${plan.runtime} runtime is unavailable: ${error instanceof Error ? error.message : String(error)}`);
          log("Checking llama.cpp acceleration and choosing a compatible reviewed GGUF model before downloading weights.");
          const fallbackModel = plan.gpu.memory >= 64 * GIB ? "mistral-5-nano" : plan.gpu.memory >= 22 * GIB ? "muse-glimmer-1.5" : plan.gpu.memory >= 15.5 * GIB ? "inkling-2-mini" : "ornith-9b";
          return attempt({ ...options, model: fallbackModel }, false);
        }
        throw error;
      }
      for (const { artifact, directory } of localInstallArtifacts(plan, home)) await (dependencies.download || downloadLocalArtifact)(artifact, directory, { log });
      log("Loading the model and checking image input plus tool calls…");
      let connection: LocalConnection | null = null;
      try {
        connection = await connect(plan, home);
        await verify(connection);
        // Only tune a first installation we own. Existing selections may be
        // serving concurrent tasks, so repeating setup never benchmarks/stops
        // their service. The selected speed result is retained for later use.
        if (automatic && !previouslyConfigured && connection.started && plan.acceleration !== "none") {
          log(`Comparing ${plan.acceleration} with ordinary decoding on synthetic tasks…`);
          const acceleratedPlan = plan;
          const acceleratedRate = await benchmark(connection);
          if (!await stop(home, connection.apiKey)) throw new Error("Local runtime ownership changed during the speed check. Retry setup.");
          connection = null;
          plan = { ...plan, acceleration: "none" };
          connection = await connect(plan, home);
          await verify(connection);
          const baselineRate = await benchmark(connection);
          if (acceleratedRate > baselineRate * 1.05) {
            if (!await stop(home, connection.apiKey)) throw new Error("Local runtime ownership changed during the speed check. Retry setup.");
            connection = null;
            plan = acceleratedPlan;
            connection = await connect(plan, home);
            await verify(connection);
          }
          plan = { ...plan, accelerationTuned: true };
          updateRecommendation();
          log(`Speed check: ${acceleratedPlan.acceleration} ${acceleratedRate.toFixed(1)} vs ordinary ${baselineRate.toFixed(1)} output tokens/s. Selected ${plan.acceleration}.`);
        }
        writeLocalJson(path.join(localRoot(home), "selection.json"), plan);
      } catch (error) {
        if (connection?.started) await stop(home, connection.apiKey).catch(() => {});
        throw error;
      }
      log("Local AI is ready and selected for the BetterWright harness.");
      log("Run betterwright or betterwright exec \"<task>\". Use --model local to select it explicitly.");
      log("The runtime starts automatically when needed. betterwright local stop releases its memory.");
      return recommendation;
    };
    return attempt(options, true);
  });
}

function directorySizeBytes(target: string): number {
  let total = 0;
  if (!fs.existsSync(target)) return 0;
  const stat = fs.lstatSync(target);
  if (stat.isSymbolicLink() || stat.isFile()) return stat.size;
  if (!stat.isDirectory()) return 0;
  for (const entry of fs.readdirSync(target, { withFileTypes: true })) {
    total += directorySizeBytes(path.join(target, entry.name));
  }
  return total;
}

function pruneEmptyParents(start: string, stopAt: string) {
  let current = path.resolve(start);
  const boundary = path.resolve(stopAt);
  while (current !== boundary && current.startsWith(`${boundary}${path.sep}`)) {
    try {
      if (fs.readdirSync(current).length > 0) break;
      fs.rmdirSync(current);
      current = path.dirname(current);
    } catch { break; }
  }
}

function findSavedInstalledPlan(
  options: LocalSetupOptions,
  hardware: Awaited<ReturnType<typeof detectLocalHardware>>,
  home: string,
): LocalPlan | null {
  const plansDir = path.join(localRoot(home), "plans");
  if (!fs.existsSync(plansDir)) return null;
  const candidates: Array<{ plan: LocalPlan; mtimeMs: number }> = [];
  for (const entry of fs.readdirSync(plansDir, { withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
    const file = path.join(plansDir, entry.name);
    try {
      const plan = decodeLocalPlan(JSON.parse(fs.readFileSync(file, "utf8")));
      if (plan.platform !== hardware.platform || plan.arch !== hardware.arch) continue;
      if (plan.modelId !== options.model) continue;
      if (options.quant && plan.quant.toLowerCase() !== options.quant.toLowerCase()) continue;
      if (options.acceleration && options.acceleration !== "auto" && plan.acceleration !== options.acceleration) continue;
      if (options.context !== undefined && plan.context !== Number(options.context)) continue;
      if (options.moeOffload && !plan.moeOffload) continue;
      const present = localInstallArtifacts(plan, home).every(({ artifact, directory }) =>
        fs.existsSync(path.join(directory, artifact.name)),
      );
      if (!present) continue;
      candidates.push({ plan, mtimeMs: fs.statSync(file).mtimeMs });
    } catch { /* Ignore unreadable or outdated plan files. */ }
  }
  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return candidates[0]?.plan || null;
}

/** Switch selection.json to an already-downloaded, checksum-verified model
 * with zero network downloads. */
export async function useLocalModel(
  options: LocalSetupOptions,
  home = defaultHome(),
  dependencies: Pick<LocalSetupDependencies, "detect" | "status"> & { verify?: typeof verifyLocalArtifact } = {},
) {
  if (!options.model) throw new Error("Specify a model id, for example: betterwright local use qwen4-35b");
  const detect = dependencies.detect || detectLocalHardware;
  const status = dependencies.status || localServiceStatus;
  const verify = dependencies.verify || verifyLocalArtifact;
  return withLocalLock(home, "setup", () => withLocalLock(home, "lifecycle", async () => {
    const running = await status(home);
    if (running.error) throw new Error(running.error);
    let saved: ReturnType<typeof readLocalPlan> = null;
    try { saved = readLocalPlan(home); } catch { /* Allow switching away from a damaged selection. */ }
    let hardware = await detect();
    if (!hardware.gpus.length && saved && saved.platform === hardware.platform && saved.arch === hardware.arch) {
      hardware = { ...hardware, gpus: [saved.gpu] };
    }
    const installedPlan = findSavedInstalledPlan(options, hardware, home);
    const recommendation = installedPlan
      ? {
          plan: installedPlan,
          model: localModel(installedPlan),
          downloadBytes: localInstallArtifacts(installedPlan, home).reduce((sum, item) => sum + item.artifact.bytes, 0),
          vramBytes: localModelVramBytes(localModel(installedPlan)),
          reserveBytes: 0,
          acceleratorReserveBytes: 0,
          reason: `Reusing saved local installation for ${installedPlan.modelId} (${installedPlan.quant}, ${installedPlan.gpu.backend}).`,
        }
      : recommendLocalModel(hardware, options);
    const { plan } = recommendation;
    if (running.running && running.planId !== localPlanId(plan)) {
      throw new Error("Another managed local model is running. Run betterwright local stop before switching models.");
    }
    // Verify the runtime and every pinned model/draft file already exist locally.
    localRuntimeExecutable(plan, home);
    const readyFile = path.join(runtimeDirectory(plan, home), ".ready");
    if (!fs.existsSync(readyFile)) {
      throw new Error(`The ${plan.runtime} runtime is not ready on disk. Run betterwright local setup --model ${plan.modelId} first.`);
    }
    for (const { artifact, directory } of localInstallArtifacts(plan, home)) {
      const target = path.join(directory, artifact.name);
      if (!await verify(target, artifact)) {
        throw new Error(`Model ${plan.modelId} (${plan.quant}) is not completely downloaded and verified on disk. Run betterwright local setup --model ${plan.modelId} to install it.`);
      }
    }
    const selectionFile = path.join(localRoot(home), "selection.json");
    const previousSelection = fs.existsSync(selectionFile) ? fs.readFileSync(selectionFile) : null;
    writeLocalJson(selectionFile, plan);
    if (!hasReadyLocalInstallation(home)) {
      if (previousSelection !== null) fs.writeFileSync(selectionFile, previousSelection, { mode: 0o600 });
      else fs.rmSync(selectionFile, { force: true });
      throw new Error(`Could not switch selection to ${plan.modelId}: runtime verification failed. Run betterwright local setup --model ${plan.modelId}.`);
    }
    return recommendation;
  }, 10_000));
}

export interface RemoveLocalModelsOptions {
  model?: string;
  unused?: boolean;
  all?: boolean;
}

/** Reclaim disk space from cached local models without touching running weights. */
export async function removeLocalModels(
  options: RemoveLocalModelsOptions,
  home = defaultHome(),
  dependencies: Pick<LocalSetupDependencies, "status"> = {},
): Promise<{ removed: string[]; reclaimedBytes: number; clearedSelection: boolean }> {
  const modes = [Boolean(options.model), Boolean(options.unused), Boolean(options.all)].filter(Boolean).length;
  if (modes !== 1) {
    throw new Error("Use exactly one target: betterwright local rm <model>, betterwright local rm --unused, or betterwright local rm --all.");
  }
  const status = dependencies.status || localServiceStatus;
  return withLocalLock(home, "setup", () => withLocalLock(home, "lifecycle", async () => {
    const running = await status(home);
    if (running.error) throw new Error(running.error);
    let activePlan: ReturnType<typeof readLocalPlan> = null;
    try { activePlan = readLocalPlan(home); } catch { /* Corrupted selection does not protect unused dirs. */ }
    const modelsRoot = path.join(localRoot(home), "models");
    const draftsRoot = path.join(localRoot(home), "drafts");
    const selectionFile = path.join(localRoot(home), "selection.json");
    const removed: string[] = [];
    let reclaimedBytes = 0;
    let clearedSelection = false;

    const removePath = (target: string, label: string) => {
      if (!fs.existsSync(target)) return;
      reclaimedBytes += directorySizeBytes(target);
      fs.rmSync(target, { recursive: true, force: true });
      removed.push(label);
    };

    if (options.all) {
      if (running.running) throw new Error("A managed local model is running. Run betterwright local stop before removing all models.");
      removePath(modelsRoot, "models");
      removePath(draftsRoot, "drafts");
      fs.rmSync(path.join(localRoot(home), "plans"), { recursive: true, force: true });
      if (fs.existsSync(selectionFile)) {
        fs.rmSync(selectionFile, { force: true });
        clearedSelection = true;
      }
      return { removed, reclaimedBytes, clearedSelection };
    }

    if (options.model) {
      const targetId = options.model.trim();
      if (!/^[a-zA-Z0-9_.-]+$/.test(targetId) || [".", ".."].includes(targetId)) {
        throw new Error(`Invalid model id "${options.model}".`);
      }
      if (running.running && activePlan?.modelId === targetId) {
        throw new Error(`Model "${targetId}" is currently running. Run betterwright local stop before removing it.`);
      }
      const targetDir = path.join(modelsRoot, targetId);
      if (!fs.existsSync(targetDir)) {
        throw new Error(`No cached files found for local model "${targetId}".`);
      }
      removePath(targetDir, targetId);
      if (activePlan?.modelId === targetId && fs.existsSync(selectionFile)) {
        fs.rmSync(selectionFile, { force: true });
        clearedSelection = true;
      }
      return { removed, reclaimedBytes, clearedSelection };
    }

    // --unused: keep only the active selection's model/draft directories.
    const activeModelDir = activePlan ? path.resolve(modelDirectory(activePlan, home)) : null;
    const activeUsesVllmDraft = Boolean(activePlan && activePlan.acceleration === "dflash2" && activePlan.modelId === "qwen-27b" && activePlan.runtime === "vllm");
    const activeDraftDir = activeUsesVllmDraft ? path.resolve(draftDirectory(home)) : null;
    if (fs.existsSync(modelsRoot)) {
      for (const modelEntry of fs.readdirSync(modelsRoot, { withFileTypes: true })) {
        if (!modelEntry.isDirectory()) continue;
        const modelIdDir = path.join(modelsRoot, modelEntry.name);
        for (const revEntry of fs.readdirSync(modelIdDir, { withFileTypes: true })) {
          if (!revEntry.isDirectory()) continue;
          const revDir = path.join(modelIdDir, revEntry.name);
          for (const quantEntry of fs.readdirSync(revDir, { withFileTypes: true })) {
            const quantDir = path.resolve(path.join(revDir, quantEntry.name));
            if (activeModelDir && quantDir === activeModelDir) continue;
            removePath(quantDir, `${modelEntry.name}/${quantEntry.name}`);
          }
          pruneEmptyParents(revDir, modelsRoot);
        }
        pruneEmptyParents(modelIdDir, modelsRoot);
      }
    }
    if (fs.existsSync(draftsRoot) && !activeDraftDir) {
      removePath(draftsRoot, "drafts");
    }
    return { removed, reclaimedBytes, clearedSelection };
  }, 10_000));
}

export async function runLocalCommand(args: string[], { home = defaultHome(), log = console.log }: { home?: string; log?: LocalLog } = {}): Promise<number> {
  const positional = positionalArgs(args), command = positional[0] || "setup";
  const allowed = new Set(["--preference", "--model", "--quant", "--acceleration", "--context", "--moe-offload", "--unused", "--all", "--json"]);
  for (const arg of args.filter(a => a.startsWith("--"))) if (!allowed.has(arg.split("=")[0])) { log(`Unknown local AI option: ${arg}`); return 1; }
  const validCommands = ["setup", "plan", "models", "status", "start", "stop", "use", "rm"];
  const maxPositional = ["use", "rm"].includes(command) ? 2 : 1;
  if (positional.length > maxPositional || !validCommands.includes(command)) { log("Use betterwright local setup|plan|models|status|start|stop|use|rm."); return 1; }
  const json = args.includes("--json");
  if (json && !["plan", "models", "status", "use", "rm"].includes(command)) { log("--json is supported by local plan, local models, local status, local use, and local rm."); return 1; }
  const options: LocalSetupOptions = {
    preference: flagValue(args, "--preference"),
    model: flagValue(args, "--model") || (command === "use" ? positional[1] : undefined),
    quant: flagValue(args, "--quant"),
    acceleration: flagValue(args, "--acceleration"),
    context: flagValue(args, "--context"),
    moeOffload: args.includes("--moe-offload") || undefined,
  };
  for (const flag of ["--preference", "--model", "--quant", "--acceleration", "--context"]) {
    const value = flagValue(args, flag);
    if (args.some(a => a === flag || a.startsWith(`${flag}=`)) && (!value || value.startsWith("--"))) { log(`${flag} requires a value.`); return 1; }
  }
  try {
    if (command === "setup") { await setupLocalAI(options, home, log); return 0; }
    if (command === "use") {
      const recommendation = await useLocalModel(options, home);
      if (json) log(JSON.stringify({ ok: true, plan: recommendation.plan, model: recommendation.model.name }, null, 2));
      else log(`Switched local AI to ${recommendation.model.name} · ${recommendation.model.quant} · ${recommendation.plan.runtime} · ${Math.round(recommendation.plan.context / 1024)}K · ${recommendation.plan.acceleration} (no download required).`);
      return 0;
    }
    if (command === "rm") {
      const outcome = await removeLocalModels({ model: positional[1] || flagValue(args, "--model"), unused: args.includes("--unused"), all: args.includes("--all") }, home);
      if (json) log(JSON.stringify({ ok: true, ...outcome }, null, 2));
      else if (!outcome.removed.length) log("No cached local model files matched.");
      else log(`Removed ${outcome.removed.join(", ")} (reclaimed ${(outcome.reclaimedBytes / GIB).toFixed(2)} GiB).${outcome.clearedSelection ? " Cleared active local selection." : ""}`);
      return 0;
    }
    if (command === "models") {
      const hardware = await detectLocalHardware();
      const catalog = localCatalogSummary(hardware);
      if (json) log(JSON.stringify({ hardware, models: catalog }, null, 2));
      else {
        for (const entry of catalog) {
          const badge = entry.recommended ? " [recommended]" : entry.fits ? " [fits]" : " [does not fit]";
          const detail = entry.fits ? `quant ${entry.fitQuant} · ${entry.vramGiB} GiB VRAM${entry.downloadGiB && entry.vramGiB && entry.downloadGiB > entry.vramGiB ? ` (${entry.downloadGiB} GiB download)` : ""}` : entry.note || "incompatible";
          log(`${entry.id.padEnd(16)} ${entry.name}${badge} · ${entry.runtime} · up to ${Math.round(entry.maxContext / 1024)}K · ${detail}`);
        }
      }
      return 0;
    }
    if (command === "plan") {
      const recommendation = recommendLocalModel(await detectLocalHardware(), options);
      if (json) log(JSON.stringify(recommendation, null, 2));
      else log(`${recommendation.model.name} · ${recommendation.model.quant} · ${recommendation.plan.runtime} · ${Math.round(recommendation.plan.context / 1024)}K · ${recommendation.plan.acceleration}\n${recommendation.reason}\n${(recommendation.downloadBytes / GIB).toFixed(2)} GiB of model files${recommendation.vramBytes < recommendation.downloadBytes ? ` (${(recommendation.vramBytes / GIB).toFixed(2)} GiB VRAM)` : ""}. Run betterwright --local to verify the accelerator and install.`);
      return 0;
    }
    if (command === "stop") { log(await stopLocalService(home) ? "Local AI stopped; model files and harness selection are retained." : "No managed local runtime is running."); return 0; }
    if (command === "start") { await configuredLocalConnection(home); log("Local AI is ready."); return 0; }
    const plan = readLocalPlan(home), status = await localServiceStatus(home);
    if (status.error && !json) { log(`Local AI: ${status.error}`); return 1; }
    const report = { configured: Boolean(plan), model: plan ? localModel(plan).name : null, quant: plan?.quant || null, runtime: plan?.runtime || null, acceleration: plan?.acceleration || null, ...status };
    log(json ? JSON.stringify(report, null, 2) : plan ? `${report.model} · ${report.quant} · ${report.runtime}: ${status.ready ? "ready" : status.running ? "starting" : "stopped (starts when the harness needs it)"}` : "No local model configured. Run betterwright --local.");
    return status.error ? 1 : 0;
  } catch (error) {
    const message = error?.message || String(error);
    log(json ? JSON.stringify({ ok: false, error: message }) : `Local AI: ${message}`);
    return 1;
  }
}

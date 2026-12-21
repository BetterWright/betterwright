import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import { modelReadiness, preferredModelId } from "../../dist/src/doctor.js";
import { decodeLocalPlan, detectAmdGpus, detectLocalHardware, draftDirectory, GIB, localArtifactPath, localCatalogSummary, localInstallArtifacts, localModel, localModelRequestProfile, localPlanId, localQwenReasoning, localRoot, modelDirectory, parseLlamaDevices, parseNvidiaGpus, readLocalPlan, recommendLocalModel, writeLocalJson } from "../../dist/src/local-ai.js";
import { LOCAL_DFLASH2, LOCAL_MODELS } from "../../dist/src/local-ai-catalog.js";
import { removeLocalModels, setupLocalAI, useLocalModel, verifyLocalModel } from "../../dist/src/local-ai-cli.js";
import { LOCAL_ESCHA_REQUIREMENTS } from "../../dist/src/local-ai-escha-lock.js";
import { checkLocalDisk, downloadLocalArtifact, ESCHA_LIBRARIES_VERSION, GCC_VERSION, hasReadyLocalInstallation, LLAMA_ROCM_VERSION, LLAMA_VERSION, LOCAL_PYTHON_VERSION, LOCAL_RUNTIMES, llamaRuntimeEnvironment, llamaRuntimeKey, localRuntimeEnvironment, localRuntimeReady, runtimeDirectory, stageLocalRuntime, UV_ARCHIVES, UV_VERSION, VLLM_VERSION, verifyLocalArtifact, withLocalLock } from "../../dist/src/local-ai-install.js";
import { localProcessInstance, localProcessIsGone } from "../../dist/src/local-ai-process.js";
import { ensureLocalService, localServerArguments, localServiceStatus, serveLocalAI, stopLocalService, stopLocalServiceIfOwned } from "../../dist/src/local-ai-service.js";
import { LOCAL_ESCHA_LIBRARIES, LOCAL_GCC_ARTIFACTS } from "../../dist/src/local-ai-toolchain-lock.js";
import { LOCAL_VLLM_REQUIREMENTS } from "../../dist/src/local-ai-vllm-lock.js";
import { makeTempDir } from "./helpers/temp-dir.js";

const quiet = () => {};
function hardware(memory = 64, vram = memory, vendor = "apple", platform = vendor === "apple" ? "darwin" : "linux", compute = 0) {
  return { platform, arch: platform === "darwin" ? "arm64" : "x64", memory: memory * GIB,
    gpus: [{ id: vendor === "apple" ? "MTL0" : vendor === "nvidia" ? "CUDA0" : "Vulkan0", name: `${vendor} test GPU`,
      memory: vram * GIB, freeMemory: vram * GIB, backend: vendor === "apple" ? "metal" : vendor === "nvidia" ? "cuda" : "vulkan",
      vendor, compute, uuid: vendor === "nvidia" ? "GPU-1234-abcd" : "" }] };
}
const cases: Array<[string, ReturnType<typeof hardware>, string, string, string]> = [
  ["5090", hardware(64, 32, "nvidia", "linux", 12), "muse-glimmer-1.5", "UD-Q5_K_XL", "llama.cpp"],
  ["Pro 6000 Blackwell", hardware(128, 96, "nvidia", "linux", 12), "mistral-5-nano", "UD-Q8_K_XL", "llama.cpp"],
  ["A10G Ampere", hardware(16, 24, "nvidia", "linux", 8.6), "muse-glimmer-1.5", "UD-Q4_K_XL", "llama.cpp"],
  ["RTX 4090", hardware(64, 24, "nvidia", "linux", 8.9), "muse-glimmer-1.5", "UD-Q4_K_XL", "llama.cpp"],
  ["RTX 4080 16 GB", hardware(32, 16, "nvidia", "linux", 8.9), "inkling-2-mini", "IQ3_S", "llama.cpp"],
  ["Radeon 7900 XTX", hardware(64, 24, "amd"), "muse-glimmer-1.5", "UD-Q4_K_XL", "llama.cpp"],
  ["Windows RTX 4090", hardware(64, 24, "nvidia", "win32", 8.9), "muse-glimmer-1.5", "UD-Q4_K_XL", "llama.cpp"],
  ["A100 Ampere", hardware(128, 80, "nvidia", "linux", 8), "mistral-5-nano", "UD-Q4_K_XL", "llama.cpp"],
  ["H100 Hopper", hardware(128, 80, "nvidia", "linux", 9), "mistral-5-nano", "UD-Q4_K_XL", "llama.cpp"],
  ["H200 Hopper", hardware(256, 141, "nvidia", "linux", 9), "mistral-5-nano", "UD-Q8_K_XL", "llama.cpp"],
  ["RTX 6000 Ada", hardware(128, 48, "nvidia", "linux", 8.9), "muse-glimmer-1.5", "UD-Q6_K_XL", "llama.cpp"],
  ["Windows 5090", hardware(64, 32, "nvidia", "win32", 12), "muse-glimmer-1.5", "UD-Q5_K_XL", "llama.cpp"],
  ["AMD 12 GB", hardware(32, 12, "amd"), "ornith-9b", "Q6_K", "llama.cpp"],
  ["AMD 16 GB", hardware(32, 16, "amd"), "inkling-2-mini", "IQ3_S", "llama.cpp"],
  ["AMD 32 GB", hardware(64, 32, "amd"), "muse-glimmer-1.5", "UD-Q5_K_XL", "llama.cpp"],
  ["Intel Arc 16 GB", hardware(32, 16, "intel", "win32"), "inkling-2-mini", "IQ3_S", "llama.cpp"],
  ["Apple 16 GB", hardware(16, 12), "ornith-9b", "Q6_K", "llama.cpp"],
  ["Apple 24 GB", hardware(24, 18), "inkling-2-mini", "IQ3_S", "llama.cpp"],
  ["Apple 32 GB", hardware(32, 24), "muse-glimmer-1.5", "UD-Q4_K_XL", "llama.cpp"],
  ["Apple 64 GB working set", hardware(64, 51.8), "muse-glimmer-1.5", "UD-Q6_K_XL", "llama.cpp"],
  ["Apple 96 GB", hardware(96, 72), "mistral-5-nano", "UD-Q8_K_XL", "llama.cpp"],
  ["Apple 128 GB", hardware(128, 100), "mistral-5-nano", "UD-Q8_K_XL", "llama.cpp"],
];
for (const [name, host, id, quant, runtime] of cases) {
  test(`local recommendation: ${name}`, () => {
    const r = recommendLocalModel(host);
    assert.deepEqual([r.model.id, r.model.quant, r.plan.runtime], [id, quant, runtime]);
    assert.ok(r.model.bits >= 3);
    assert.ok(r.vramBytes + r.reserveBytes <= (host.platform === "darwin" ? host.memory : host.gpus[0].memory));
  });
}
test("preferences and reviewed overrides preserve the quant floor", () => {
  assert.equal(recommendLocalModel(hardware(), { preference: "speed" }).model.id, "qwen4-35b");
  assert.equal(recommendLocalModel(hardware(), { preference: "speed" }).model.quant, "UD-Q4_K_XL");
  assert.equal(recommendLocalModel(hardware(), { preference: "quality" }).model.id, "muse-glimmer-1.5");
  assert.equal(recommendLocalModel(hardware(), { preference: "quality" }).model.quant, "Q8_0");
  assert.equal(recommendLocalModel(hardware(), { model: "ornith-35b", quant: "q5_k_m" }).model.quant, "Q5_K_M");
  assert.equal(recommendLocalModel(hardware(64, 32, "nvidia", "linux", 12), { preference: "speed" }).model.id, "qwen4-35b");
  assert.equal(recommendLocalModel(hardware(64, 32, "nvidia", "linux", 12), { preference: "speed" }).model.quant, "UD-Q4_K_XL");
  assert.equal(recommendLocalModel(hardware(128, 96, "nvidia", "linux", 12), { preference: "speed" }).model.id, "qwen4-35b");
  for (const options of [{ quant: "Q2_K" }, { model: "arbitrary/repo" }, { preference: "tiny" }, { model: "qwen-27b" }, { context: "8192" }]) {
    assert.throws(() => recommendLocalModel(hardware(), options));
  }
  assert.throws(() => recommendLocalModel(hardware(32, 12, "amd"), { model: "nex-mini" }), /fits/);
});
test("acceleration matches published draft heads and reserves separate drafter memory", () => {
  const large = recommendLocalModel(hardware(128, 96, "nvidia", "linux", 12), { model: "qwen-27b" });
  const small = recommendLocalModel(hardware(64, 32, "nvidia", "linux", 12), { model: "qwen-27b" });
  assert.equal(large.plan.acceleration, "dflash2"); assert.equal(small.plan.acceleration, "mtp");
  const drafts = LOCAL_DFLASH2.files.reduce((n, f) => n + f.bytes, 0);
  assert.equal(large.downloadBytes - small.downloadBytes, drafts);
  assert.equal(large.reserveBytes, small.reserveBytes + 2 * GIB);
  assert.equal(recommendLocalModel(hardware(), { model: "nex-mini" }).plan.acceleration, "none");
  assert.equal(recommendLocalModel(hardware(), { model: "ornith-9b" }).plan.acceleration, "mtp");
  assert.equal(recommendLocalModel(hardware(), { model: "ornith-35b" }).plan.acceleration, "mtp");
  assert.equal(recommendLocalModel(hardware(), { model: "muse-glimmer-1.5" }).plan.acceleration, "dflash2");
  assert.equal(recommendLocalModel(hardware(), { model: "qwen4-35b" }).plan.acceleration, "dflash2");
  assert.equal(recommendLocalModel(hardware(), { model: "qwen4-35b", acceleration: "mtp" }).plan.acceleration, "mtp");
  assert.equal(recommendLocalModel(hardware(32, 16, "nvidia", "linux", 8.9)).plan.acceleration, "dspark");
  assert.equal(recommendLocalModel(hardware(128, 96, "nvidia", "linux", 12)).plan.acceleration, "mtp");
  assert.throws(() => recommendLocalModel(hardware(), { model: "nex-mini", acceleration: "mtp" }), /does not publish MTP/);
  assert.throws(() => recommendLocalModel(hardware(), { model: "ornith-9b", acceleration: "dflash2" }), /DFlash2 needs/);
  assert.throws(() => recommendLocalModel(hardware(), { model: "ornith-9b", acceleration: "dspark" }), /DSpark needs/);
  assert.throws(() => recommendLocalModel(hardware(), { acceleration: "unreviewed" }), /--acceleration/);
  const none = recommendLocalModel(hardware(128, 96, "nvidia", "linux", 12), { model: "qwen-27b", acceleration: "none" });
  assert.equal(none.plan.acceleration, "none"); assert.notEqual(localPlanId(none.plan), localPlanId(large.plan));
  assert.equal(modelDirectory(none.plan), modelDirectory(large.plan)); // Reuse target weights.
  const files = localInstallArtifacts(large.plan, "/tmp/test-local");
  assert.equal(files.filter(f => f.directory === draftDirectory("/tmp/test-local")).length, 2);
  assert.equal(localInstallArtifacts(none.plan).length, none.model.files.length);
  const { acceleration: _acceleration, ...legacy } = none.plan;
  assert.equal(decodeLocalPlan(legacy).acceleration, "none");
  assert.throws(() => decodeLocalPlan({ ...large.plan, modelId: "nex-mini", quant: "Q4_K_M", runtime: "llama.cpp" }), /Invalid/);
});
test("small devices, CPU-only hosts and combined small GPUs are refused", () => {
  for (const host of [hardware(8), hardware(64, 8, "nvidia"), { ...hardware(), gpus: [] }, { ...hardware(), platform: "freebsd" }]) {
    assert.throws(() => recommendLocalModel(host));
  }
  const host = hardware(64, 8, "nvidia"); host.gpus.push({ ...host.gpus[0], id: "CUDA1" });
  assert.throws(() => recommendLocalModel(host), /more than 8 GB/);
});
test("automatic selection evaluates model fit on each GPU before choosing a busy larger card", () => {
  const host = hardware(64, 32, "nvidia", "linux", 12);
  host.gpus[0].freeMemory = 4 * GIB;
  host.gpus.push({ ...hardware(64, 16, "nvidia", "linux", 8.9).gpus[0], id: "CUDA1", uuid: "GPU-2345-abcd" });
  const r = recommendLocalModel(host);
  assert.equal(r.plan.gpu.id, "CUDA1"); assert.equal(r.model.id, "inkling-2-mini");
  assert.equal(r.model.quant, "IQ3_S");
  host.gpus[0].freeMemory = host.gpus[0].memory;
  assert.equal(recommendLocalModel(host).plan.gpu.id, "CUDA0");
});
test("hardware parsers recognize real Metal, Vulkan and CUDA output without counting CPU memory", async () => {
  const gpu = parseNvidiaGpus("0, NVIDIA GeForce RTX 5090, 32768, 30000, 12.0, GPU-1234-abcd")[0];
  assert.equal(gpu.memory, 32 * GIB); assert.equal(gpu.compute, 12);
  const devices = parseLlamaDevices("  MTL0: Apple M4 Max (53084 MiB, 53083 MiB free)\n BLAS: Accelerate (0 MiB, 0 MiB free)\n Vulkan0: AMD Radeon RX 9070 (16384 MiB, 15000 MiB free)");
  assert.equal(devices.length, 2); assert.equal(devices[1].vendor, "amd"); assert.equal(devices[0].id, "MTL0");
  const result = await detectLocalHardware({ platform: "win32", arch: "x64", memory: 64 * GIB, probe: async () => "0, NVIDIA GeForce RTX 5090, 32768, 30000, 12.0, GPU-1234-abcd" });
  assert.equal(result.gpus[0].uuid, gpu.uuid);
});
test("all catalog downloads are immutable, checksummed and from reviewed publishers", () => {
  for (const model of LOCAL_MODELS) {
    assert.ok(model.bits >= 3 || model.id === "qwen-27b-escha" && model.quant === "Escha-W2"); assert.match(model.revision, /^[a-f0-9]{40}$/);
    assert.match(model.repository, /^(bartowski|ornith-ai|unsloth|Qwen|ISTA-DASLab|ProCreations|meta-models)\//);
    if (model.runtime === "llama.cpp") assert.ok(model.files.some(f => f.role === "mmproj" || f.name.startsWith("mmproj-")));
    for (const file of model.files) {
      assert.match(file.sha256, /^[a-f0-9]{64}$/); assert.ok(file.bytes > 0);
      assert.equal(file.url, `https://huggingface.co/${model.repository}/resolve/${model.revision}/${file.subdirectory ? `${file.subdirectory}/` : ""}${file.name}`);
    }
    for (const draft of [model.drafts?.mtp, model.drafts?.dflash2, model.drafts?.dspark]) {
      if (!draft) continue;
      const repo = draft.repository || model.repository;
      const rev = draft.revision || model.revision;
      for (const file of draft.files) {
        assert.match(file.sha256, /^[a-f0-9]{64}$/); assert.ok(file.bytes > 0);
        assert.equal(file.url, `https://huggingface.co/${repo}/resolve/${rev}/${file.subdirectory ? `${file.subdirectory}/` : ""}${file.name}`);
      }
    }
  }
  for (const key of Object.keys(LOCAL_RUNTIMES)) for (const file of LOCAL_RUNTIMES[key]) {
    assert.ok(file.url.startsWith("https://github.com/ggml-org/llama.cpp/releases/download/b"));
    assert.match(file.sha256, /^[a-f0-9]{64}$/);
  }
  assert.equal(LLAMA_VERSION, "b13583");
  assert.equal(LLAMA_ROCM_VERSION, "b13468");
  for (const file of [...LOCAL_GCC_ARTIFACTS, ...LOCAL_ESCHA_LIBRARIES]) {
    assert.match(file.url, /^https:\/\/conda\.anaconda\.org\/conda-forge\/(linux-64|noarch)\//);
    assert.match(file.sha256, /^[a-f0-9]{64}$/); assert.ok(file.bytes > 0);
    assert.ok(file.url.endsWith(`/${file.name}`));
  }
  for (const file of LOCAL_DFLASH2.files) {
    assert.match(file.sha256, /^[a-f0-9]{64}$/); assert.ok(file.bytes > 0);
    assert.equal(file.url, `https://huggingface.co/${LOCAL_DFLASH2.repository}/resolve/${LOCAL_DFLASH2.revision}/${file.name}`);
  }
});
test("saved plans round-trip privately and free VRAM does not create a different installation", () => {
  const home = makeTempDir("bw-local-plan-");
  const plan = recommendLocalModel(hardware()).plan;
  writeLocalJson(path.join(localRoot(home), "selection.json"), plan);
  assert.deepEqual(readLocalPlan(home), plan);
  assert.equal(localPlanId(plan), localPlanId({ ...plan, gpu: { ...plan.gpu, freeMemory: 0 } }));
  assert.notEqual(localPlanId(plan), localPlanId({ ...plan, quant: "UD-Q4_K_XL" }));
  assert.throws(() => decodeLocalPlan({ ...plan, gpu: { ...plan.gpu, id: "../../evil" } }), /Invalid/);
  assert.equal(preferredModelId({ env: { BETTERWRIGHT_HOME: home, OPENAI_API_KEY: "fake" }, auth: {} }).model, "local");
  if (process.platform !== "win32") assert.equal(fs.statSync(path.join(localRoot(home), "selection.json")).mode & 0o777, 0o600);
});
const bytes = Buffer.from("A small reproducible model artifact");
const artifact = { name: "model.gguf", bytes: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex"), url: "https://models.example/model.gguf" };
test("download verifies cache and resumes partial bytes without buffering model files", async () => {
  const dir = makeTempDir("bw-local-download-");
  fs.writeFileSync(path.join(dir, "model.gguf.part"), bytes.subarray(0, 7));
  let calls = 0;
  const fetchImpl = async (_url, init) => {
    calls++; assert.equal(init.headers.range, "bytes=7-");
    return new Response(bytes.subarray(7), { status: 206, headers: { "content-range": `bytes 7-${bytes.length - 1}/${bytes.length}` } });
  };
  const file = await downloadLocalArtifact(artifact, dir, { fetchImpl, log: quiet });
  await downloadLocalArtifact(artifact, dir, { fetchImpl, log: quiet });
  assert.equal(calls, 1); assert.deepEqual(fs.readFileSync(file), bytes); assert.ok(await verifyLocalArtifact(file, artifact));
});
test("download restarts when Range is ignored and rejects corrupt, oversized and redirected HTTP bytes", async () => {
  const dir = makeTempDir("bw-local-download-");
  fs.writeFileSync(path.join(dir, "model.gguf.part"), bytes.subarray(0, 5));
  await downloadLocalArtifact(artifact, dir, { fetchImpl: async () => new Response(bytes), log: quiet });
  fs.unlinkSync(path.join(dir, artifact.name));
  await assert.rejects(downloadLocalArtifact(artifact, dir, { fetchImpl: async () => new Response(Buffer.alloc(bytes.length)), log: quiet }), /Checksum/);
  assert.ok(!fs.existsSync(path.join(dir, "model.gguf.part")));
  await assert.rejects(downloadLocalArtifact(artifact, dir, { fetchImpl: async () => new Response(Buffer.alloc(bytes.length + 1)), log: quiet }), /exceeded/);
  await assert.rejects(downloadLocalArtifact(artifact, dir, { fetchImpl: async () => new Response(null, { status: 302, headers: { location: "http://models.example/unsafe" } }), log: quiet }), /HTTPS/);
  await assert.rejects(downloadLocalArtifact({ ...artifact, name: "../escape" }, dir), /manifest/);
});
test("truncated downloads survive for retry and invalid ranges cannot append to them", async () => {
  const dir = makeTempDir("bw-local-download-");
  await assert.rejects(downloadLocalArtifact(artifact, dir, { fetchImpl: async () => new Response(bytes.subarray(0, 4)), log: quiet }), /interrupted/);
  await assert.rejects(downloadLocalArtifact(artifact, dir, { fetchImpl: async () => new Response(bytes, { status: 206, headers: { "content-range": "bytes 0-3/4" } }), log: quiet }), /byte range/);
  assert.deepEqual(fs.readFileSync(path.join(dir, "model.gguf.part")), bytes.subarray(0, 4));
});
test("setup serializes mutations and only selects a model after the image/tool check", async () => {
  const home = makeTempDir("bw-local-setup-"), events: string[] = [];
  const dependencies = {
    detect: async () => hardware(), installLlama: async () => { events.push("runtime"); return "llama-server"; },
    installRuntime: async () => "llama-server", probe: async () => "MTL0: Apple M4 Max (53084 MiB, 53083 MiB free)",
    disk: async () => {}, status: async () => ({ running: false }), stop: async () => true,
    download: async () => { events.push("download"); return "file"; }, connect: async () => ({ model: "local", apiKey: "fake", baseURL: "http://127.0.0.1:1/v1" }),
    verify: async () => { events.push("verified"); assert.equal(readLocalPlan(home), null); },
  };
  await setupLocalAI({}, home, quiet, dependencies);
  assert.equal(events[0], "runtime"); assert.equal(events.at(-1), "verified"); assert.equal(readLocalPlan(home).modelId, "muse-glimmer-1.5");
  assert.deepEqual(fs.readdirSync(home), ["local-ai"]);
  await assert.rejects(withLocalLock(home, "setup", () => withLocalLock(home, "setup", async () => {})), /already in progress/);
  const previous = fs.readFileSync(path.join(localRoot(home), "selection.json"), "utf8");
  await assert.rejects(setupLocalAI({ model: "ornith-9b" }, home, quiet, { ...dependencies, verify: async () => { throw new Error("invalid tool call"); } }), /invalid tool/);
  assert.equal(fs.readFileSync(path.join(localRoot(home), "selection.json"), "utf8"), previous);
});
test("setup rejects drivers, small memory and changed running models before weight downloads", async () => {
  const home = makeTempDir("bw-local-fail-"), events: string[] = [];
  const common = { installLlama: async () => "llama-server", probe: async () => "", download: async () => { events.push("download"); }, disk: async () => {} };
  await assert.rejects(setupLocalAI({}, home, quiet, { ...common, detect: async () => hardware(8) }), /more than 8 GB/);
  await assert.rejects(setupLocalAI({}, home, quiet, { ...common, detect: async () => hardware() }), /no accelerated GPU/);
  await assert.rejects(setupLocalAI({}, home, quiet, { ...common, detect: async () => hardware(), probe: async () => "MTL0: Apple M4 Max (53084 MiB, 53083 MiB free)", status: async () => ({ running: true, planId: "other" }) }), /Another local model/);
  assert.deepEqual(events, []); assert.equal(readLocalPlan(home), null);
});
test("failed setup never stops a concurrently started or reused service", async () => {
  const home = makeTempDir("bw-local-setup-ownership-");
  const stopped: string[] = [];
  const common = { detect: async () => hardware(), installLlama: async () => "llama-server", installRuntime: async () => "llama-server",
    probe: async () => "MTL0: Apple M4 Max (53084 MiB, 53083 MiB free)", status: async () => ({ running: false }),
    disk: async () => {}, download: async () => "file", stop: async (_home, token) => { stopped.push(token); return true; },
    verify: async () => { throw new Error("probe failed"); } };
  await assert.rejects(setupLocalAI({}, home, quiet, { ...common, connect: async () => { throw new Error("Another managed model is running"); } }), /Another/);
  for (const started of [false, true]) {
    await assert.rejects(setupLocalAI({}, home, quiet, { ...common,
      connect: async () => ({ model: "local", apiKey: started ? "new-owned-key" : "concurrent-key", baseURL: "http://127.0.0.1:1/v1", started }) }), /probe failed/);
  }
  assert.deepEqual(stopped, ["new-owned-key"]);
});
test("first automatic setup keeps acceleration only when the measured improvement exceeds noise", async () => {
  for (const faster of [false, true]) {
    const home = makeTempDir("bw-local-tune-"), modes: string[] = [], stopped: string[] = [];
    const dependencies = { detect: async () => hardware(), installLlama: async () => "llama-server", installRuntime: async () => "llama-server",
      probe: async () => "MTL0: Apple M4 Max (53084 MiB, 53083 MiB free)", status: async () => ({ running: false }),
      disk: async () => {}, download: async () => "file", verify: async () => {},
      stop: async (_home, token) => { stopped.push(token); return true; },
      connect: async plan => { modes.push(plan.acceleration); return { model: "local", apiKey: plan.acceleration, baseURL: "http://127.0.0.1:1/v1", started: true }; },
      benchmark: async connection => connection.apiKey === "mtp" ? faster ? 150 : 102 : 100 };
    const result = await setupLocalAI({ model: "ornith-9b" }, home, quiet, dependencies);
    assert.equal(result.plan.acceleration, faster ? "mtp" : "none");
    assert.equal(readLocalPlan(home).accelerationTuned, true);
    assert.deepEqual(modes, faster ? ["mtp", "none", "mtp"] : ["mtp", "none"]);
    assert.deepEqual(stopped, faster ? ["mtp", "none"] : ["mtp"]);
    modes.length = 0; stopped.length = 0;
    await setupLocalAI({ model: "ornith-9b" }, home, quiet, { ...dependencies, benchmark: async () => { throw new Error("Do not retune an existing selection"); } });
    assert.deepEqual(modes, [faster ? "mtp" : "none"]); assert.deepEqual(stopped, []);
  }
});
test("readiness requires a parsed tool call with the actual image color", async () => {
  const connection = { model: "local", apiKey: "private-probe-key", baseURL: "http://127.0.0.1:1234/v1" };
  await verifyLocalModel(connection, async (_url, init) => {
    const request = JSON.parse(init.body);
    assert.equal(init.headers.authorization, "Bearer private-probe-key");
    assert.deepEqual(request.chat_template_kwargs, { enable_thinking: false, reasoning_effort: "medium" });
    assert.match(request.messages[0].content[1].image_url.url, /^data:image\/png;base64,/);
    return Response.json({ choices: [{ message: { tool_calls: [{ function: { name: "betterwright_probe", arguments: JSON.stringify({ color: "red", marker: "local-setup-check" }) } }] } }] });
  });
  await assert.rejects(verifyLocalModel(connection, async () => Response.json({ choices: [{ message: { content: "red" } }] })), /did not complete/);
});
test("runtime arguments keep vision, context and all layers on the selected accelerator", () => {
  const plan = recommendLocalModel(hardware()).plan;
  const args = localServerArguments(plan, 1234, "/tmp/local");
  for (const flag of ["--mmproj", "--jinja", "--flash-attn", "--device"]) assert.ok(args.includes(flag));
  assert.equal(args[args.indexOf("--host") + 1], "127.0.0.1");
  assert.equal(args[args.indexOf("--gpu-layers") + 1], "999");
  const cuda = localServerArguments(recommendLocalModel(hardware(64, 32, "nvidia", "linux", 12), { model: "qwen-27b" }).plan, 1234);
  assert.equal(cuda[cuda.indexOf("--tool-call-parser") + 1], "qwen3_coder");
  assert.ok(cuda.includes("--enforce-eager"));
  assert.equal(JSON.parse(cuda[cuda.indexOf("--speculative-config") + 1]).method, "mtp");
  const dflash = localServerArguments(recommendLocalModel(hardware(128, 96, "nvidia", "linux", 12), { model: "qwen-27b" }).plan, 1234, "/tmp/local");
  assert.deepEqual(JSON.parse(dflash[dflash.indexOf("--speculative-config") + 1]), { method: "dflash", model: draftDirectory("/tmp/local"), num_speculative_tokens: 7 });
  const mtp = localServerArguments(recommendLocalModel(hardware(), { model: "ornith-9b" }).plan, 1234);
  assert.equal(mtp[mtp.indexOf("--spec-type") + 1], "draft-mtp");
  assert.equal(mtp[mtp.indexOf("--spec-draft-device") + 1], "MTL0");
});
test("supervisor authenticates control, hides the key and owns child shutdown", async () => {
  const home = makeTempDir("bw-local-service-");
  const plan = { ...recommendLocalModel(hardware()).plan, platform: process.platform, arch: process.arch };
  const id = localPlanId(plan), runtime = runtimeDirectory(plan, home);
  fs.mkdirSync(runtime, { recursive: true });
  fs.writeFileSync(path.join(runtime, process.platform === "win32" ? "llama-server.exe" : "llama-server"), "fixture");
  writeLocalJson(path.join(localRoot(home), "plans", `${id}.json`), plan);
  const fixture = path.join(home, "model-server.cjs");
  fs.writeFileSync(fixture, `const http=require('node:http');http.createServer((q,r)=>{if(q.headers.authorization!=='Bearer '+process.env.LLAMA_API_KEY){r.writeHead(403).end();return}r.setHeader('content-type','application/json');r.end(JSON.stringify({data:[{id:'betterwright-local'}]}))}).listen(Number(process.env.FIXTURE_PORT),'127.0.0.1');`);
  let child;
  const done = serveLocalAI(id, home, (_command, args, options) => {
    child = spawn(process.execPath, [fixture], { ...options, env: { ...options.env, FIXTURE_PORT: args[args.indexOf("--port") + 1] } });
    return child;
  });
  try {
    let ready = false;
    for (let i = 0; i < 100; i++) { if ((await localServiceStatus(home)).ready) { ready = true; break; } await new Promise(r => setTimeout(r, 50)); }
    assert.ok(ready);
    assert.equal(await stopLocalServiceIfOwned(home, "another-owner"), false);
    assert.equal((await localServiceStatus(home)).ready, true);
    const state = JSON.parse(fs.readFileSync(path.join(localRoot(home), "service.json"), "utf8"));
    assert.equal((await fetch(`http://127.0.0.1:${state.controlPort}/stop`, { method: "POST" })).status, 403);
    assert.ok(!JSON.stringify(await localServiceStatus(home)).includes(state.token));
    // An unreachable owner must remain authoritative, even if its API key
    // no longer authenticates. Never orphan its live child by replacing it.
    writeLocalJson(path.join(localRoot(home), "service.json"), { ...state, token: "0".repeat(64) });
    try {
      await assert.rejects(ensureLocalService(plan, home, 100), /Ownership was retained/);
      await assert.rejects(stopLocalService(home), /Ownership was retained/);
      assert.equal((await localServiceStatus(home)).running, true);
      assert.equal(JSON.parse(fs.readFileSync(path.join(localRoot(home), "service.json"), "utf8")).token, "0".repeat(64));
    } finally { writeLocalJson(path.join(localRoot(home), "service.json"), state); }
    assert.equal(await stopLocalService(home), true); await done;
    assert.ok(child.exitCode !== null || child.signalCode !== null);
    assert.equal((await localServiceStatus(home)).running, false);
  } finally { await stopLocalService(home); child?.kill(); await done; }
});
test("failed ownership publication terminates the already spawned inference child", async () => {
  const home = makeTempDir("bw-local-publication-error-");
  const plan = { ...recommendLocalModel(hardware()).plan, platform: process.platform, arch: process.arch };
  const id = localPlanId(plan), runtime = runtimeDirectory(plan, home);
  fs.mkdirSync(runtime, { recursive: true });
  fs.writeFileSync(path.join(runtime, process.platform === "win32" ? "llama-server.exe" : "llama-server"), "fixture");
  writeLocalJson(path.join(localRoot(home), "plans", `${id}.json`), plan);
  fs.mkdirSync(path.join(localRoot(home), "service.json"));
  fs.writeFileSync(path.join(localRoot(home), "service.json", "block-rename"), "fixture");
  let child;
  await assert.rejects(serveLocalAI(id, home, (_command, _args, options) => {
    child = spawn(process.execPath, ["--eval", "setInterval(()=>{},1000)"], options);
    return child;
  }));
  assert.ok(child); assert.ok(child.exitCode !== null || child.signalCode !== null);
  assert.ok(!fs.existsSync(path.join(localRoot(home), `service.json.${process.pid}.tmp`)));
});
test("local help and fresh status do not install or initialize integrations", () => {
  const home = makeTempDir("bw-local-cli-");
  for (const args of [["--local", "--help"], ["local", "--help"], ["local", "status", "--json"]]) {
    const result = spawnSync(process.execPath, ["dist/bin/betterwright.js", ...args], { encoding: "utf8", env: { ...process.env, BETTERWRIGHT_HOME: home } });
    assert.equal(result.status, 0, result.stderr);
    if (args.includes("--json")) assert.equal(JSON.parse(result.stdout).configured, false);
    else assert.match(result.stdout, /local/i);
  }
  assert.deepEqual(fs.readdirSync(home), []);
});
test("JSON status reports invalid ownership with a failing exit code", () => {
  const home = makeTempDir("bw-local-status-error-");
  writeLocalJson(path.join(localRoot(home), "service.json"), {});
  const result = spawnSync(process.execPath, ["dist/bin/betterwright.js", "local", "status", "--json"], { encoding: "utf8", env: { ...process.env, BETTERWRIGHT_HOME: home } });
  assert.equal(result.status, 1, result.stderr);
  const report = JSON.parse(result.stdout);
  assert.equal(report.ready, false); assert.match(report.error, /Invalid local service/);
});
test("local model discovery normalizes source case without starting inference", () => {
  const home = makeTempDir("bw-local-model-list-");
  writeLocalJson(path.join(localRoot(home), "selection.json"), recommendLocalModel(hardware()).plan);
  const result = spawnSync(process.execPath, ["dist/bin/betterwright.js", "models", "LOCAL"], { encoding: "utf8", env: { ...process.env, BETTERWRIGHT_HOME: home } });
  assert.equal(result.status, 1); assert.match(result.stderr, /No available models/);
  const lower = spawnSync(process.execPath, ["dist/bin/betterwright.js", "models", "local"], { encoding: "utf8", env: { ...process.env, BETTERWRIGHT_HOME: home } });
  assert.equal(result.stdout, lower.stdout);
  assert.ok(!hasReadyLocalInstallation(home));
  assert.deepEqual(fs.readdirSync(localRoot(home)), ["selection.json"]);
});
test("runtime extraction publishes only validated trees and recovers interrupted staging", async () => {
  const directory = path.join(makeTempDir("bw-local-extract-"), "runtime");
  fs.mkdirSync(directory); fs.writeFileSync(path.join(directory, "old-partial"), "old");
  fs.mkdirSync(`${directory}.installing`); fs.writeFileSync(path.join(`${directory}.installing`, "interrupted"), "old");
  await assert.rejects(stageLocalRuntime(directory, async staging => {
    assert.deepEqual(fs.readdirSync(staging), []);
    fs.writeFileSync(path.join(staging, "partial"), "failed"); throw new Error("extraction interrupted");
  }), /interrupted/);
  assert.deepEqual(fs.readdirSync(directory), ["old-partial"]);
  assert.ok(!fs.existsSync(`${directory}.installing`));
  await stageLocalRuntime(directory, async staging => {
    assert.deepEqual(fs.readdirSync(staging), []);
    fs.writeFileSync(path.join(staging, "complete"), "validated");
  });
  assert.deepEqual(fs.readdirSync(directory), ["complete"]);
});
test("runtime readiness rejects stale markers and missing or broken executables", async () => {
  const directory = makeTempDir("bw-local-runtime-ready-");
  fs.writeFileSync(path.join(directory, ".ready"), "version-1");
  assert.equal(await localRuntimeReady(directory, "version-1", process.execPath), true);
  assert.equal(await localRuntimeReady(directory, "version-2", process.execPath), false);
  assert.equal(await localRuntimeReady(directory, "version-1", path.join(directory, "missing")), false);
  fs.writeFileSync(path.join(directory, "broken"), "broken");
  assert.equal(await localRuntimeReady(directory, "version-1", path.join(directory, "broken")), false);
});

test("Windows retries Vulkan if a CUDA binary starts but cannot enumerate its GPU", async () => {
  const home = makeTempDir("bw-local-cuda-fallback-"), backends: string[] = [];
  const r = await setupLocalAI({}, home, quiet, {
    detect: async () => hardware(64, 16, "nvidia", "win32", 8.9),
    installLlama: async (_platform, backend) => { backends.push(backend); return backend; },
    probe: async executable => executable === "cuda" ? "Available devices:" : "Vulkan0: NVIDIA test GPU (16384 MiB, 16100 MiB free)",
    status: async () => ({ running: false }), disk: async () => {}, installRuntime: async () => "vulkan",
    download: async () => "file", connect: async () => ({ model: "local", apiKey: "fake", baseURL: "http://127.0.0.1:1/v1" }), verify: async () => {},
  });
  assert.deepEqual(backends, ["cuda", "vulkan"]); assert.equal(r.plan.gpu.backend, "vulkan");
});

test("explicit vLLM model, quant and draft choices never silently switch models", async () => {
  for (const options of [{ model: "qwen-27b" }, { model: "qwen-27b", quant: "NVFP4" }, { model: "qwen-27b", acceleration: "dflash2" }]) {
    const home = makeTempDir("bw-local-vllm-explicit-");
    let fallback = false, downloaded = false;
    await assert.rejects(setupLocalAI(options, home, quiet, {
      detect: async () => hardware(128, 96, "nvidia", "linux", 12), status: async () => ({ running: false }), disk: async () => {},
      installRuntime: async () => { throw new Error("unsupported runtime"); },
      installLlama: async () => { fallback = true; return "cuda"; }, download: async () => { downloaded = true; return "file"; },
    }), /unsupported runtime/);
    assert.equal(fallback, false); assert.equal(downloaded, false); assert.equal(readLocalPlan(home), null);
  }
});

test("a complete verified partial is installed without another download after a crash", async () => {
  const dir = makeTempDir("bw-local-complete-partial-");
  fs.writeFileSync(path.join(dir, "model.gguf.part"), bytes);
  const file = await downloadLocalArtifact(artifact, dir, { fetchImpl: async () => { throw new Error("must stay offline"); }, log: quiet });
  assert.deepEqual(fs.readFileSync(file), bytes); assert.ok(!fs.existsSync(`${file}.part`));
  await assert.rejects(downloadLocalArtifact({ ...artifact, name: ".." }, dir), /manifest/);
});

test("old ownerless locks recover, while fresh and live owners are never stolen", async () => {
  const home = makeTempDir("bw-local-abandoned-lock-");
  fs.mkdirSync(localRoot(home), { recursive: true });
  const lock = path.join(localRoot(home), "setup.lock");
  fs.writeFileSync(lock, "");
  await assert.rejects(withLocalLock(home, "setup", async () => {}), /already in progress/);
  const past = new Date(Date.now() - 60_000); fs.utimesSync(lock, past, past);
  let entered = false;
  await withLocalLock(home, "setup", async () => { entered = true; assert.ok(fs.existsSync(path.join(lock, "owner.json"))); });
  assert.ok(entered);
  fs.writeFileSync(lock, JSON.stringify({ pid: process.pid })); fs.utimesSync(lock, past, past);
  await assert.rejects(withLocalLock(home, "setup", async () => {}), /already in progress/);
});
test("stop waits for a startup that has not published service state yet", async () => {
  const home = makeTempDir("bw-local-stop-race-");
  let release;
  const held = withLocalLock(home, "lifecycle", () => new Promise<void>(resolve => { release = resolve; }));
  let stopped = false;
  const stop = stopLocalService(home).then(result => { stopped = true; return result; });
  await new Promise(resolve => setTimeout(resolve, 100)); assert.equal(stopped, false);
  release(); await held; assert.equal(await stop, false); assert.equal(stopped, true);
});
test("an invalid saved local selection cannot silently redirect a task to cloud", () => {
  const home = makeTempDir("bw-local-invalid-selection-");
  fs.mkdirSync(localRoot(home), { recursive: true }); fs.writeFileSync(path.join(localRoot(home), "selection.json"), "broken");
  assert.equal(preferredModelId({ env: { BETTERWRIGHT_HOME: home, OPENAI_API_KEY: "configured-cloud-key" }, auth: {} }).model, "local");
  assert.throws(() => readLocalPlan(home), /repair/);
});

test("the isolated vLLM environment pins Python and every resolved dependency", () => {
  assert.equal(LOCAL_PYTHON_VERSION, "3.12.13");
  assert.equal(VLLM_VERSION, "0.35.0");
  assert.equal(UV_VERSION, "0.14.0");
  assert.ok(UV_ARCHIVES.x64.url.includes("0.14.0"));
  assert.ok(UV_ARCHIVES.arm64.url.includes("0.14.0"));
  const pins = LOCAL_VLLM_REQUIREMENTS.trim().split("\n");
  assert.equal(pins.length, 200);
  assert.ok(pins.includes(`vllm==${VLLM_VERSION}`));
  for (const pin of pins) assert.match(pin, /^[a-z0-9_.-]+==[a-z0-9.+-]+$/i);
});

test("restart verifies file content before launching and only reclaims conclusively dead owners", async () => {
  const home = makeTempDir("bw-local-restart-checksum-");
  const plan = { ...recommendLocalModel(hardware()).plan, platform: process.platform, arch: process.arch };
  const runtime = runtimeDirectory(plan, home), directory = modelDirectory(plan, home);
  fs.mkdirSync(runtime, { recursive: true }); fs.mkdirSync(directory, { recursive: true });
  fs.writeFileSync(path.join(runtime, process.platform === "win32" ? "llama-server.exe" : "llama-server"), "fixture");
  const file = path.join(directory, localModel(plan).files[0].name);
  fs.writeFileSync(file, Buffer.alloc(bytes.length)); // Same size, wrong hash.
  const dead = spawnSync(process.execPath, ["--eval", ""], { encoding: "utf8" });
  assert.equal(dead.status, 0);
  writeLocalJson(path.join(localRoot(home), "service.json"), { controlPort: 1, port: 1, planId: localPlanId(plan), token: "1".repeat(64), supervisorPid: dead.pid, childPid: dead.pid });
  let verified = 0;
  await assert.rejects(ensureLocalService(plan, home, 100, async target => { verified++; return verifyLocalArtifact(target, artifact); }), /checksum/);
  assert.equal(verified, 1); assert.ok(!fs.existsSync(path.join(localRoot(home), "service.json")));
  assert.ok(!fs.existsSync(path.join(localRoot(home), "plans")));
});

test("diagnostics reject missing and truncated installation files while preserving local intent", () => {
  const home = makeTempDir("bw-local-damaged-");
  const plan = { ...recommendLocalModel(hardware(), { acceleration: "none" }).plan, platform: process.platform, arch: process.arch };
  const model = localModel(plan), original = model.files;
  const env = { BETTERWRIGHT_HOME: home };
  writeLocalJson(path.join(localRoot(home), "selection.json"), plan);
  try {
    model.files = [artifact]; // Small real files exercise diagnostics without model downloads.
    assert.ok(modelReadiness({ env, auth: {} }).localError);
    const runtime = runtimeDirectory(plan, home), directory = modelDirectory(plan, home);
    fs.mkdirSync(runtime, { recursive: true }); fs.mkdirSync(directory, { recursive: true });
    fs.writeFileSync(path.join(runtime, process.platform === "win32" ? "llama-server.exe" : "llama-server"), "fixture");
    fs.writeFileSync(path.join(runtime, ".ready"), LLAMA_VERSION);
    const file = path.join(directory, artifact.name);
    fs.writeFileSync(file, bytes);
    assert.ok(hasReadyLocalInstallation(home));
    assert.ok(modelReadiness({ env, auth: {} }).sources.includes("local (managed harness model)"));
    fs.truncateSync(file, 1);
    assert.ok(!hasReadyLocalInstallation(home));
    fs.rmSync(file);
    assert.ok(modelReadiness({ env, auth: {} }).localError);
    assert.equal(preferredModelId({ env, auth: {} }).model, "local");
  } finally { model.files = original; }
});

test("recycled PIDs release stale locks and service records without signaling the replacement", async () => {
  const home = makeTempDir("bw-local-recycled-pid-");
  const instance = localProcessInstance(process.pid);
  assert.ok(instance); assert.ok(!localProcessIsGone(process.pid, instance));
  assert.ok(localProcessIsGone(process.pid, "previous-process-instance"));
  const lock = path.join(localRoot(home), "setup.lock");
  fs.mkdirSync(lock, { recursive: true });
  fs.writeFileSync(path.join(lock, "owner.json"), JSON.stringify({ pid: process.pid, instance: "previous-process-instance" }));
  assert.equal(await withLocalLock(home, "setup", async () => "reclaimed"), "reclaimed");
  writeLocalJson(path.join(localRoot(home), "service.json"), { controlPort: 1, port: 1, planId: "a".repeat(24), token: "b".repeat(64), supervisorPid: process.pid, childPid: process.pid,
    supervisorInstance: "previous-process-instance", childInstance: "previous-process-instance" });
  assert.equal((await localServiceStatus(home)).running, false);
  assert.equal(await stopLocalService(home), false);
  assert.ok(!fs.existsSync(path.join(localRoot(home), "service.json")));
});

test("a supervisor spawn error fails promptly instead of holding the startup lock", async () => {
  const home = makeTempDir("bw-local-spawn-failure-");
  const plan = { ...recommendLocalModel(hardware()).plan, platform: process.platform, arch: process.arch };
  const runtime = runtimeDirectory(plan, home);
  fs.mkdirSync(runtime, { recursive: true });
  fs.writeFileSync(path.join(runtime, process.platform === "win32" ? "llama-server.exe" : "llama-server"), "fixture");
  const started = Date.now();
  await assert.rejects(ensureLocalService(plan, home, 10000, async () => true, (_command, _args, options) =>
    spawn(process.execPath, ["--eval", ""], { ...options, cwd: path.join(home, "missing-directory") })), /Cannot start the local supervisor/);
  assert.ok(Date.now() - started < 5000);
  assert.ok(!fs.existsSync(path.join(localRoot(home), "lifecycle.lock")));
});


test("AMD kernel detection pairs accessible PCI nodes with VRAM and ROCm architecture", () => {
  const root = makeTempDir("bw-local-amd-kernel-"), drm = path.join(root, "drm"), kfd = path.join(root, "kfd");
  const device = path.join(drm, "renderD128", "device"), node = path.join(kfd, "2");
  fs.mkdirSync(device, { recursive: true }); fs.mkdirSync(node, { recursive: true });
  for (const [name, value] of Object.entries({ vendor: "0x1002", mem_info_vram_total: String(192 * GIB), mem_info_vram_used: String(2 * GIB), product_name: "AMD Instinct MI300X OAM", uevent: "PCI_SLOT_NAME=0000:05:00.0" })) fs.writeFileSync(path.join(device, name), value);
  fs.writeFileSync(path.join(node, "properties"), "gfx_target_version 90402\nvendor_id 4098\nlocation_id 1280\ndomain 0\n");
  const native = detectAmdGpus(drm, kfd);
  assert.equal(native.length, 1); assert.equal(native[0].memory, 192 * GIB); assert.equal(native[0].freeMemory, 190 * GIB); assert.equal(native[0].gfx, "gfx942");
  const runtime = parseLlamaDevices("ROCm0: AMD Instinct MI300X (196592 MiB, 196054 MiB free)", native);
  assert.equal(runtime[0].gfx, "gfx942"); assert.equal(runtime[0].backend, "rocm");
  assert.equal(parseLlamaDevices("ROCm0: AMD Instinct MI300X (196592 MiB, 196054 MiB free)", [...native, { ...native[0], id: "ROCm1" }])[0].gfx, "gfx942");
  const unnamed = native.map(gpu => ({ ...gpu, name: "AMD GPU" }));
  assert.equal(parseLlamaDevices("ROCm0: AMD Instinct MI300X (196592 MiB, 196054 MiB free)", unnamed)[0].gfx, "gfx942");
  assert.equal(parseLlamaDevices("ROCm0: AMD Instinct MI300X (196592 MiB, 196054 MiB free)", [...unnamed, { ...unnamed[0], id: "ROCm1" }])[0].gfx, undefined);
  assert.equal(parseLlamaDevices("ROCm0: AMD Instinct MI300X (98304 MiB, 98000 MiB free)", unnamed)[0].gfx, undefined);
  const plan = recommendLocalModel({ platform: "linux", arch: "x64", memory: 256 * GIB, gpus: runtime }).plan;
  assert.deepEqual(decodeLocalPlan(plan), plan); assert.equal(plan.modelId, "mistral-5-nano");
  assert.throws(() => decodeLocalPlan({ ...plan, gpu: { ...plan.gpu, gfx: "../../invalid" } }), /Invalid/);
  // Mid-tier ROCm (48 GB) automatically selects Qwen4-35B-A3B and refuses Muse Glimmer 1.5 vision on b13468.
  const midRocm = { platform: "linux", arch: "x64", memory: 128 * GIB, gpus: [{ ...runtime[0], memory: 48 * GIB, freeMemory: 48 * GIB }] };
  assert.equal(recommendLocalModel(midRocm).model.id, "qwen4-35b");
  assert.throws(() => recommendLocalModel(midRocm, { model: "muse-glimmer-1.5" }), /b13583/);
  for (const [target, gfx] of [[90010, "gfx90a"], [90008, "gfx908"], [90500, "gfx950"]]) {
    fs.writeFileSync(path.join(node, "properties"), `gfx_target_version ${target}\nvendor_id 4098\nlocation_id 1280\ndomain 0\n`);
    assert.equal(detectAmdGpus(drm, kfd)[0].gfx, gfx);
  }
  fs.writeFileSync(path.join(device, "mem_info_vram_total"), "unknown");
  assert.equal(detectAmdGpus(drm, kfd).length, 0);
});

test("MI300X setup selects private ROCm before downloading model weights", async () => {
  const home = makeTempDir("bw-local-rocm-setup-"), calls: string[] = [];
  const host = hardware(256, 192, "amd");
  Object.assign(host.gpus[0], { id: "ROCm0", name: "AMD Instinct MI300X OAM", backend: "rocm", gfx: "gfx942" });
  const result = await setupLocalAI({}, home, quiet, {
    detect: async () => host, status: async () => ({ running: false }), disk: async () => {},
    installLlama: async (_platform, backend, _home, _log, gfx) => { calls.push(`${backend}:${gfx}`); return "rocm"; },
    probe: async () => "ROCm0: AMD Instinct MI300X (196592 MiB, 196054 MiB free)",
    installRuntime: async () => "rocm", download: async () => { calls.push("weights"); return "file"; },
    connect: async () => ({ model: "local", apiKey: "fake", baseURL: "http://127.0.0.1:1/v1" }), verify: async () => {},
  });
  assert.equal(calls[0], "rocm:gfx942"); assert.equal(result.plan.gpu.backend, "rocm"); assert.equal(readLocalPlan(home)?.gpu.gfx, "gfx942");
  assert.match(runtimeDirectory(result.plan, home), /linuxRocm$/);
});

test("ambiguous AMD runtime names try Vulkan before downloading weights", async () => {
  const home = makeTempDir("bw-local-rocm-name-fallback-"), calls: string[] = [];
  const host = hardware(256, 192, "amd");
  Object.assign(host.gpus[0], { id: "ROCm0", name: "AMD GPU", backend: "rocm", gfx: "gfx942" });
  host.gpus.push({ ...host.gpus[0], id: "ROCm1" });
  const result = await setupLocalAI({}, home, quiet, {
    detect: async () => host, status: async () => ({ running: false }), disk: async () => {},
    installLlama: async (_platform, backend) => { calls.push(backend); return backend; },
    probe: async executable => `${executable === "rocm" ? "ROCm0" : "Vulkan0"}: AMD Instinct MI300X (196592 MiB, 196054 MiB free)`,
    installRuntime: async plan => { assert.equal(plan.gpu.backend, "vulkan"); return "vulkan"; },
    download: async () => { calls.push("weights"); return "file"; },
    connect: async () => ({ model: "local", apiKey: "fake", baseURL: "http://127.0.0.1:1/v1" }), verify: async () => {},
  });
  assert.deepEqual(calls.slice(0, 2), ["rocm", "vulkan"]); assert.equal(calls[2], "weights"); assert.equal(result.plan.gpu.backend, "vulkan");
});

test("startup timeout terminates a suspended supervisor before it can publish ownership", { skip: process.platform === "win32" }, async () => {
  const home = makeTempDir("bw-local-suspended-start-");
  const plan = { ...recommendLocalModel(hardware()).plan, platform: process.platform, arch: process.arch };
  const runtime = runtimeDirectory(plan, home), marker = path.join(home, "resumed");
  fs.mkdirSync(runtime, { recursive: true }); fs.writeFileSync(path.join(runtime, "llama-server"), "fixture");
  let child: ReturnType<typeof spawn> | null = null;
  try {
    await assert.rejects(ensureLocalService(plan, home, 1000, async () => true, (_command, _args, options) => {
      child = spawn(process.execPath, ["--eval", "process.kill(process.pid, 'SIGSTOP'); require('node:fs').writeFileSync(process.argv[1], 'orphan'); setInterval(()=>{},1000)", marker], options);
      return child;
    }), /startup timed out/);
    assert.ok(child && (child.exitCode !== null || child.signalCode !== null));
    assert.ok(!fs.existsSync(marker)); assert.ok(!fs.existsSync(path.join(localRoot(home), "service.json")));
    assert.ok(!fs.existsSync(path.join(localRoot(home), "lifecycle.lock")));
  } finally { if (child && child.exitCode === null && child.signalCode === null) child.kill("SIGKILL"); }
});

test("free VRAM must include the planned workspace without double-counting macOS", async () => {
  const host = hardware(32, 16, "amd"), home = makeTempDir("bw-local-busy-gpu-");
  host.gpus[0].freeMemory = 14.5 * GIB;
  const candidate = recommendLocalModel(host);
  assert.ok(candidate.vramBytes + 2 * GIB < host.gpus[0].freeMemory);
  assert.ok(candidate.vramBytes + candidate.acceleratorReserveBytes > host.gpus[0].freeMemory);
  let downloaded = false;
  await assert.rejects(setupLocalAI({}, home, quiet, {
    detect: async () => host, status: async () => ({ running: false }), installLlama: async () => "vulkan",
    probe: async () => "Vulkan0: amd test GPU (16384 MiB, 14848 MiB free)", download: async () => { downloaded = true; return "file"; },
  }), /not enough free accelerator memory/);
  assert.equal(downloaded, false);
  const apple = recommendLocalModel(hardware(16, 12));
  assert.equal(apple.reserveBytes, 6 * GIB); assert.equal(apple.acceleratorReserveBytes, 2 * GIB);
  assert.ok(apple.vramBytes + apple.acceleratorReserveBytes <= 12 * GIB);
});

test("mixed-case local aliases take the managed setup path", () => {
  const home = makeTempDir("bw-local-uppercase-");
  for (const selector of ["LOCAL", "LoCaL/LOCAL"]) {
    const result = spawnSync(process.execPath, ["--eval", `import {resolveModelSelection} from ${JSON.stringify(path.resolve("dist/src/agent.js"))}; try { await resolveModelSelection(${JSON.stringify(selector)}); } catch (error) { console.log(error.message); }`], {
      env: { ...process.env, BETTERWRIGHT_HOME: home }, encoding: "utf8", timeout: 10000,
    });
    assert.equal(result.status, 0, result.stderr); assert.match(result.stdout, /No local model is configured/);
  }
});

test("failed child spawn never signals PID zero or retains empty ownership", { skip: process.platform === "win32" }, async () => {
  const home = makeTempDir("bw-local-zero-child-");
  const source = `
    import {spawn} from 'node:child_process';
    import fs from 'node:fs'; import path from 'node:path';
    import {recommendLocalModel,localRoot,localPlanId,writeLocalJson,GIB} from ${JSON.stringify(path.resolve("dist/src/local-ai.js"))};
    import {runtimeDirectory} from ${JSON.stringify(path.resolve("dist/src/local-ai-install.js"))};
    import {ensureLocalService} from ${JSON.stringify(path.resolve("dist/src/local-ai-service.js"))};
    import {localProcessInstance} from ${JSON.stringify(path.resolve("dist/src/local-ai-process.js"))};
    const home=${JSON.stringify(home)};
    const plan=recommendLocalModel({platform:process.platform,arch:process.arch,memory:64*GIB,gpus:[{id:'MTL0',name:'Apple test',memory:64*GIB,freeMemory:64*GIB,backend:'metal',vendor:'apple',compute:0,uuid:''}]}).plan;
    const runtime=runtimeDirectory(plan,home);fs.mkdirSync(runtime,{recursive:true});fs.writeFileSync(path.join(runtime,'llama-server'),'fixture');
    try { await ensureLocalService(plan,home,20,async()=>true,(_command,_args,options)=>{
      const child=spawn(process.execPath,['--eval','setInterval(()=>{},1000)'],options);
      writeLocalJson(path.join(localRoot(home),'service.json'),{supervisorPid:child.pid,supervisorInstance:localProcessInstance(child.pid)||'',childPid:0,planId:localPlanId(plan),token:'a'.repeat(64),port:1,controlPort:1});
      return child;
    });throw new Error('Expected timeout'); } catch(error) { if(!error.message.includes('startup timed out'))throw error; }
    if(fs.existsSync(path.join(localRoot(home),'service.json')))throw new Error('Stale zero-child ownership');
    console.log('ZERO_CHILD_CLEANUP_PASS');
  `;
  // Isolate the fixture's process group so a regression cannot signal the test runner.
  const child = spawn(process.execPath, ["--eval", source], { detached: true, stdio: ["ignore", "pipe", "pipe"] });
  let stdout = "", stderr = "";
  child.stdout.on("data", chunk => { stdout += chunk; }); child.stderr.on("data", chunk => { stderr += chunk; });
  const timer = setTimeout(() => child.kill("SIGKILL"), 15000);
  try {
    const status = await new Promise<number | null>((resolve, reject) => { child.once("error", reject); child.once("close", resolve); });
    assert.equal(status, 0, stderr); assert.match(stdout, /ZERO_CHILD_CLEANUP_PASS/);
  } finally { clearTimeout(timer); }
});

test("forced startup cancellation discovers ownership published during the final signal", { skip: process.platform === "win32", timeout: 15000 }, async () => {
  const home = makeTempDir("bw-local-late-child-");
  const plan = { ...recommendLocalModel(hardware()).plan, platform: process.platform, arch: process.arch };
  const runtime = runtimeDirectory(plan, home);
  fs.mkdirSync(runtime, { recursive: true }); fs.writeFileSync(path.join(runtime, "llama-server"), "fixture");
  const model = spawn(process.execPath, ["--eval", "setInterval(()=>{},1000)"], { detached: true, stdio: "ignore" });
  let daemon: ReturnType<typeof spawn> | null = null, published = false;
  try {
    await assert.rejects(ensureLocalService(plan, home, 1000, async () => true, (_command, _args, options) => {
      const supervisor = spawn(process.execPath, ["--eval", "process.on('SIGTERM',()=>{}); setInterval(()=>{},1000)"], options);
      daemon = supervisor;
      const kill = supervisor.kill.bind(supervisor);
      supervisor.kill = signal => {
        if (signal === "SIGKILL") {
          published = true;
          writeLocalJson(path.join(localRoot(home), "service.json"), {
            supervisorPid: supervisor.pid, supervisorInstance: localProcessInstance(supervisor.pid) || "",
            childPid: model.pid, childInstance: localProcessInstance(model.pid) || "",
            planId: localPlanId(plan), token: "b".repeat(64), port: 1, controlPort: 1,
          });
        }
        return kill(signal);
      };
      return supervisor;
    }), /startup timed out/);
    assert.equal(published, true);
    assert.ok(model.exitCode !== null || model.signalCode !== null);
    assert.ok(!fs.existsSync(path.join(localRoot(home), "service.json")));
  } finally {
    if (model.exitCode === null && model.signalCode === null) model.kill("SIGKILL");
    if (daemon && daemon.exitCode === null && daemon.signalCode === null) daemon.kill("SIGKILL");
  }
});

test("27B profiles keep long context and a portable default, with an explicit Escha exception", () => {
  const gpu = hardware(64, 24, "nvidia", "linux", 8.9);
  for (const preference of ["balanced", "quality"]) {
    const result = recommendLocalModel(gpu, { model: "qwen-27b-gsq", preference });
    assert.equal(result.model.id, "qwen-27b-gsq");
    assert.equal(result.plan.context, 65536);
    assert.equal(result.plan.acceleration, "mtp");
    const args = localServerArguments(result.plan, 9876);
    assert.ok(args.includes("draft-mtp")); assert.ok(args.includes("q8_0"));
    assert.ok(args.includes("65536"));
  }
  const escha = recommendLocalModel(gpu, { model: "qwen-27b-escha", preference: "speed" });
  assert.equal(escha.model.id, "qwen-27b-escha"); assert.equal(escha.plan.runtime, "escha");
  assert.equal(escha.plan.context, 65536); assert.equal(escha.plan.acceleration, "mtp");
  assert.ok(localServerArguments(escha.plan, 9876).includes("fp8_e4m3"));
  assert.ok(localInstallArtifacts(escha.plan).some(item => item.artifact.name === "model.safetensors" && item.directory === path.join(modelDirectory(escha.plan), "mtp")));
  assert.deepEqual(decodeLocalPlan(escha.plan), escha.plan);
  for (const host of [hardware(32, 16, "nvidia", "linux", 8.9), hardware(64, 24, "amd"), hardware(64, 24, "nvidia", "win32", 8.9)]) {
    assert.throws(() => recommendLocalModel(host, { model: "qwen-27b-escha" }), /Escha vision requires/);
  }
  assert.throws(() => recommendLocalModel(hardware(32, 16, "amd"), { model: "qwen-27b-gsq" }), /long context/);
  assert.throws(() => recommendLocalModel(gpu, { model: "qwen-27b-gsq", quant: "IQ2_S" }), /not in the reviewed catalog/);
  assert.throws(() => recommendLocalModel(gpu, { model: "qwen-27b-gsq", acceleration: "dflash2" }), /DFlash2 needs/);
  assert.throws(() => decodeLocalPlan({ ...escha.plan, platform: "win32" }), /Invalid Escha hardware/);
  const apple = recommendLocalModel(hardware(32, 24), { model: "qwen-27b-gsq" });
  assert.deepEqual(decodeLocalPlan(apple.plan), apple.plan);
  assert.ok(apple.downloadBytes + apple.acceleratorReserveBytes <= 24 * GIB);
  assert.throws(() => recommendLocalModel(hardware(32, 16), { model: "qwen-27b-gsq" }), /fits/);
  assert.throws(() => decodeLocalPlan({ ...apple.plan, gpu: { ...apple.plan.gpu, memory: 16 * GIB } }), /headroom/);
});

test("Escha requires its measured live footprint plus headroom before any download", async () => {
  for (const memory of [22, 22.5, 23.74]) {
    const host = hardware(64, memory, "nvidia", "linux", 8.6);
    for (const acceleration of ["auto", "none", "mtp"]) {
      assert.throws(() => recommendLocalModel(host, { model: "qwen-27b-escha", acceleration }), /23.75 GiB/);
    }
  }
  for (const memory of [23.75, 24 - 64 / 1024, 24]) {
    const host = hardware(64, memory, "nvidia", "linux", 8.9);
    const recommendation = recommendLocalModel(host, { model: "qwen-27b-escha", preference: "speed" });
    assert.equal(recommendation.model.id, "qwen-27b-escha");
    assert.equal(recommendation.downloadBytes + recommendation.acceleratorReserveBytes, 23.75 * GIB);
    assert.deepEqual(decodeLocalPlan(recommendation.plan), recommendation.plan);
    assert.throws(() => decodeLocalPlan({ ...recommendation.plan, gpu: { ...recommendation.plan.gpu, memory: 22.5 * GIB } }), /Invalid Escha hardware/);
  }
  const busy = hardware(64, 24, "nvidia", "linux", 8.9);
  busy.gpus[0].freeMemory = 23.74 * GIB;
  let touchedInstaller = false;
  const unexpected = async () => { touchedInstaller = true; throw new Error("must reject before installation"); };
  await assert.rejects(setupLocalAI({ model: "qwen-27b-escha", preference: "speed" }, makeTempDir("bw-local-escha-headroom-"), quiet, {
    detect: async () => busy, status: async () => ({ running: false }),
    installRuntime: unexpected, download: unexpected, disk: unexpected,
  }), /not enough free accelerator memory/);
  assert.equal(touchedInstaller, false);
});

test("Escha installs its CUDA-12 Torch ABI without shadowing the PyPI dependency index", () => {
  const pins = LOCAL_ESCHA_REQUIREMENTS.trim().split("\n");
  assert.ok(!pins.some(pin => pin.startsWith("--extra-index-url")));
  assert.ok(pins.some(pin => pin.startsWith("torch @ https://download-r2.pytorch.org/whl/cu128/torch-2.9.1%2Bcu128-cp312-cp312-manylinux_2_28_x86_64.whl#sha256=")));
  assert.ok(pins.some(pin => pin.startsWith("torchvision @ https://download-r2.pytorch.org/whl/cu128/torchvision-0.24.1%2Bcu128-cp312-cp312-manylinux_2_28_x86_64.whl#sha256=")));
  assert.ok(pins.includes("transformers==5.10.2"));
  assert.ok(!pins.some(pin => pin.startsWith("sglang==") || pin.startsWith("vllm==")));
  for (const pin of pins) assert.match(pin, /^([a-z0-9_.-]+==[a-z0-9.+_-]+|[a-z0-9_.-]+ @ https:\/\/[^ ]+#sha256=[a-f0-9]{64})$/i);
});

test("explicit Escha failure does not silently switch models", async () => {
  const home = makeTempDir("bw-local-escha-explicit-");
  let downloaded = false;
  await assert.rejects(setupLocalAI({ model: "qwen-27b-escha", preference: "speed", acceleration: "none" }, home, quiet, {
    detect: async () => hardware(64, 24, "nvidia", "linux", 8.9), status: async () => ({ running: false }), disk: async () => {},
    installRuntime: async () => { throw new Error("unsupported runtime"); },
    download: async () => { downloaded = true; return "file"; },
  }), /unsupported runtime/);
  assert.equal(downloaded, false);
  assert.equal(readLocalPlan(home), null);
});

test("Escha disk checks reserve repair for missing, broken, or stale native dependencies", { skip: process.platform === "win32" }, async t => {
  const home = makeTempDir("bw-local-escha-disk-");
  const { plan } = recommendLocalModel(hardware(64, 24, "nvidia", "linux", 8.9), { model: "qwen-27b-escha" });
  const directory = runtimeDirectory(plan, home), python = path.join(directory, "venv", "bin", "python");
  fs.mkdirSync(path.dirname(python), { recursive: true }); fs.writeFileSync(python, "#!/bin/sh\nexit 0\n", { mode: 0o700 });
  fs.writeFileSync(path.join(directory, ".ready"), path.basename(directory).slice("escha-".length));
  const env = localRuntimeEnvironment(plan, home), gcc = env.CC, gxx = env.CXX;
  assert.ok(gcc && gxx);
  const compiler = path.dirname(path.dirname(gcc));
  fs.mkdirSync(path.dirname(gcc), { recursive: true });
  fs.symlinkSync(process.execPath, gcc); fs.symlinkSync(process.execPath, gxx);
  fs.writeFileSync(path.join(compiler, ".ready"), GCC_VERSION);
  const libraries = path.join(localRoot(home), "runtimes", `escha-libraries-${ESCHA_LIBRARIES_VERSION}`);
  const numa = path.join(libraries, "lib", "libnuma.so.1"), marker = path.join(libraries, ".ready");
  fs.mkdirSync(path.dirname(numa), { recursive: true }); fs.writeFileSync(numa, "mock native library");
  fs.writeFileSync(marker, ESCHA_LIBRARIES_VERSION);
  assert.ok(env.LD_LIBRARY_PATH?.split(path.delimiter).includes(path.dirname(numa)));
  const stats = fs.statfsSync(home);
  let available = 64 * GIB;
  t.mock.method(fs, "statfsSync", () => ({ ...stats, bsize: 1, bavail: available }));
  const healthy = await checkLocalDisk(plan, home);
  fs.rmSync(gcc);
  assert.equal((await checkLocalDisk(plan, home)).required, healthy.required + 30 * GIB);
  fs.symlinkSync(process.execPath, gcc);
  fs.rmSync(gxx); fs.writeFileSync(gxx, "broken", { mode: 0o700 });
  assert.equal((await checkLocalDisk(plan, home)).required, healthy.required + 30 * GIB);
  fs.rmSync(gxx); fs.symlinkSync(process.execPath, gxx);
  fs.writeFileSync(path.join(compiler, ".ready"), "stale-version");
  assert.equal((await checkLocalDisk(plan, home)).required, healthy.required + 30 * GIB);
  fs.writeFileSync(path.join(compiler, ".ready"), GCC_VERSION);
  fs.rmSync(numa);
  assert.equal((await checkLocalDisk(plan, home)).required, healthy.required + 30 * GIB);
  fs.writeFileSync(numa, "");
  assert.equal((await checkLocalDisk(plan, home)).required, healthy.required + 30 * GIB);
  fs.writeFileSync(numa, "mock native library"); fs.writeFileSync(marker, "stale-version");
  assert.equal((await checkLocalDisk(plan, home)).required, healthy.required + 30 * GIB);
  fs.writeFileSync(marker, ESCHA_LIBRARIES_VERSION);
  // Python still answers --version but the native loader rejects this library.
  fs.writeFileSync(python, '#!/bin/sh\n[ "$1" != "-c" ]\n');
  assert.equal((await checkLocalDisk(plan, home)).required, healthy.required + 30 * GIB);
  available = healthy.required + GIB;
  await assert.rejects(checkLocalDisk(plan, home), /free disk space/);
});

test("compact Qwen effort honors the HTTP and chat-template vocabularies", () => {
  assert.deepEqual(localQwenReasoning(), { effort: "medium", chat_template_kwargs: { enable_thinking: false, reasoning_effort: "medium" } });
  assert.deepEqual(localQwenReasoning("none"), localQwenReasoning());
  for (const value of ["low", "medium"]) {
    assert.deepEqual(localQwenReasoning(value), { effort: value, chat_template_kwargs: { enable_thinking: true, reasoning_effort: value } });
  }
  for (const value of ["high", "xhigh", "max"]) {
    assert.deepEqual(localQwenReasoning(value), { effort: "high", chat_template_kwargs: { enable_thinking: true, reasoning_effort: "xhigh" } });
  }
  assert.throws(() => localQwenReasoning("unrecognized"), /reasoning effort/);
});

test("managed compact Qwen retains reasoning through the actual harness tool loop", () => {
  // Isolate the connection mock so parallel tests still exercise real services.
  const source = `
    import assert from 'node:assert/strict';
    import {mock} from 'bun:test';
    let modelId = 'qwen-27b-escha';
    mock.module(${JSON.stringify(path.resolve("dist/src/local-ai-service.js"))}, () => ({
      configuredLocalConnection: async () => ({plan: {modelId, preference: 'speed'},
        connection: {model: 'local', baseURL: 'http://127.0.0.1:9876/v1', apiKey: 'fixture'}})
    }));
    const {resolveModelSelection, endpointModel, runAgentTask} = await import(${JSON.stringify(path.resolve("dist/src/agent.js"))});
    for (const id of ['qwen-27b-escha', 'qwen-27b-gsq']) {
      modelId = id;
      let requests = 0, browserCalls = 0;
      const model = await resolveModelSelection('local', {effort: 'high', fetchImpl: async (_url, init) => {
        const body = JSON.parse(init.body);
        assert.equal(body.chat_template_kwargs.reasoning_effort, 'xhigh');
        assert.equal(body.reasoning_effort, 'high');
        if (++requests === 1) return Response.json({choices: [{message: {content: null,
          reasoning_content: 'Synthetic reasoning marker', tool_calls: [{id: 'call-1', type: 'function',
            function: {name: 'browser', arguments: JSON.stringify({code: 'return page.title()'})}}]}, finish_reason: 'tool_calls'}]});
        const previous = body.messages.find(m => m.role === 'assistant');
        assert.equal(previous.reasoning_content, 'Synthetic reasoning marker');
        assert.equal(previous.reasoning, undefined);
        assert.match(body.messages.find(m => m.role === 'tool').content, /Synthetic title/);
        return Response.json({choices: [{message: {content: 'Synthetic title'}, finish_reason: 'stop'}]});
      }});
      const browser = {vault: null, async run() {browserCalls++; return {ok: true, result: 'Synthetic title', artifacts: []};}, async close() {}};
      const result = await runAgentTask({model, browser, task: 'Read the page title', liveView: false});
      assert.equal(result.ok, true); assert.equal(result.answer, 'Synthetic title');
      assert.equal(requests, 2); assert.equal(browserCalls, 1);
      assert.equal(result.transcript.find(m => m.role === 'assistant').reasoning, 'Synthetic reasoning marker');
      assert.equal(result.transcript.find(m => m.role === 'assistant').text, '');
    }
    // The same opaque model ID on a generic custom endpoint keeps its schema.
    const generic = endpointModel({source: 'custom', model: 'local', baseURL: 'http://127.0.0.1:9876/v1', fetchImpl: async (_url, init) => {
      const previous = JSON.parse(init.body).messages.find(m => m.role === 'assistant');
      assert.equal(previous.reasoning_content, undefined); assert.equal(previous.reasoning, undefined);
      return Response.json({choices: [{message: {content: 'done', reasoning_content: 'must not opt in', reasoning: 'also not opted in'}}]});
    }});
    const parsed = await generic.complete({system: '', tools: [], messages: [{role: 'assistant', text: '', toolCalls: [], reasoning: 'fixture'}]});
    assert.equal(parsed.reasoning, undefined);
  `;
  const result = spawnSync(process.execPath, ["--eval", source], { encoding: "utf8", timeout: 30_000 });
  assert.equal(result.status, 0, result.stderr || result.stdout);
});

test("late-2026 models wire split shards, lazy engrams, sidecar drafts, and 128K context", () => {
  // Mistral 5 Nano on 96 GB GPU: split UD-Q8_K_XL shards + BF16 mmproj + Q8_0 MTP sidecar + 128K context.
  const mistral = recommendLocalModel(hardware(128, 96, "nvidia", "linux", 12));
  assert.equal(mistral.model.id, "mistral-5-nano");
  assert.equal(mistral.model.quant, "UD-Q8_K_XL");
  assert.equal(mistral.plan.context, 131072);
  assert.equal(mistral.plan.acceleration, "mtp");
  const mistralArgs = localServerArguments(mistral.plan, 9876, "/tmp/local");
  assert.ok(mistralArgs[mistralArgs.indexOf("--model") + 1].endsWith(path.join("UD-Q8_K_XL", "NemoChonk-Nano-95B-A7B-Preview-UD-Q8_K_XL-00001-of-00002.gguf")));
  assert.equal(mistralArgs[mistralArgs.indexOf("--spec-type") + 1], "draft-mtp");
  assert.ok(mistralArgs[mistralArgs.indexOf("--spec-draft-model") + 1].endsWith("mtp-NemoChonk-Nano-95B-A7B-Preview-Q8_0.gguf"));
  assert.equal(localInstallArtifacts(mistral.plan, "/tmp/local").length, 4); // 2 weight shards + mmproj + MTP sidecar
  const mistralNoMtp = recommendLocalModel(hardware(128, 96, "nvidia", "linux", 12), { acceleration: "none" });
  assert.equal(localInstallArtifacts(mistralNoMtp.plan, "/tmp/local").length, 3); // no sidecar downloaded

  // Qwen4-35B-A3B on 32 GB GPU with speed preference: lazy-mapped engram off VRAM + 0.40 GiB DFlash2 sidecar.
  const qwen4 = recommendLocalModel(hardware(64, 32, "nvidia", "linux", 12), { preference: "speed" });
  assert.equal(qwen4.model.id, "qwen4-35b");
  assert.equal(qwen4.model.quant, "UD-Q4_K_XL");
  assert.equal(qwen4.plan.acceleration, "dflash2");
  assert.ok(qwen4.vramBytes < qwen4.downloadBytes); // engram shard excluded from VRAM budget
  assert.ok(qwen4.vramBytes + qwen4.acceleratorReserveBytes <= 32 * GIB);
  const qwen4Args = localServerArguments(qwen4.plan, 9876, "/tmp/local");
  assert.equal(qwen4Args[qwen4Args.indexOf("--load-mode") + 1], "mmap");
  assert.equal(qwen4Args[qwen4Args.indexOf("--lazy-mode") + 1], "on");
  assert.equal(qwen4Args[qwen4Args.indexOf("--override-tensor") + 1], "per_layer_token_embd=CPU");
  assert.equal(qwen4Args[qwen4Args.indexOf("--spec-type") + 1], "draft-dflash2");
  assert.equal(qwen4Args[qwen4Args.indexOf("--spec-draft-n-max") + 1], "7");
  assert.ok(qwen4Args[qwen4Args.indexOf("--spec-draft-model") + 1].endsWith(path.join("MTP", "dflash-Qwen4-35B-A3B-Q8_0.gguf")));
  // Explicit MTP uses built-in MTP head with no extra draft download.
  const qwen4Mtp = recommendLocalModel(hardware(64, 32, "nvidia", "linux", 12), { model: "qwen4-35b", acceleration: "mtp" });
  const qwen4MtpArgs = localServerArguments(qwen4Mtp.plan, 9876, "/tmp/local");
  assert.equal(qwen4MtpArgs[qwen4MtpArgs.indexOf("--spec-type") + 1], "draft-mtp");
  assert.ok(!qwen4MtpArgs.includes("--spec-draft-model"));

  // Muse Glimmer 1.5 30B on 24 GB GPU: QAT INT4 + Q8_0 mmproj + DFlash2 (block 16 -> n_max 15) + 64K context.
  const glimmer = recommendLocalModel(hardware(64, 24, "nvidia", "linux", 8.9));
  assert.equal(glimmer.model.id, "muse-glimmer-1.5");
  assert.equal(glimmer.plan.context, 65536);
  assert.equal(glimmer.plan.acceleration, "dflash2");
  const glimmerArgs = localServerArguments(glimmer.plan, 9876, "/tmp/local");
  assert.equal(glimmerArgs[glimmerArgs.indexOf("--spec-type") + 1], "draft-dflash2");
  assert.equal(glimmerArgs[glimmerArgs.indexOf("--spec-draft-n-max") + 1], "15");
  assert.ok(glimmerArgs[glimmerArgs.indexOf("--spec-draft-model") + 1].endsWith("dflash-Muse-Glimmer-1.5-30B-Q4_K_M.gguf"));

  // Inkling 2 Mini on 16 GB GPU: GSQ-RCO IQ3_S + BF16 mmproj + DSpark drafter.
  const inkling = recommendLocalModel(hardware(32, 16, "nvidia", "linux", 8.9));
  assert.equal(inkling.model.id, "inkling-2-mini");
  assert.equal(inkling.plan.acceleration, "dspark");
  const inklingArgs = localServerArguments(inkling.plan, 9876, "/tmp/local");
  assert.equal(inklingArgs[inklingArgs.indexOf("--spec-type") + 1], "draft-dspark");
  assert.equal(inklingArgs[inklingArgs.indexOf("--spec-draft-n-max") + 1], "3");
  assert.ok(inklingArgs[inklingArgs.indexOf("--spec-draft-model") + 1].endsWith("dspark-Inkling-2-Mini-Q8_0.gguf"));

  // Explicit --context override works up to each model's cap and rejects oversized caps.
  assert.equal(recommendLocalModel(hardware(64, 24, "nvidia", "linux", 8.9), { context: 131072 }).plan.context, 131072);
  assert.throws(() => recommendLocalModel(hardware(64, 24, "nvidia", "linux", 8.9), { model: "ornith-9b", context: 131072 }), /65,536/);
  assert.throws(() => localArtifactPath(mistral.plan, { name: "ok.gguf", bytes: 1, sha256: "0".repeat(64), url: "https://example.com/a", subdirectory: "../escape" }), /subdirectory/);
});

test("model-aware request profiles match each model's Jinja chat template vocabulary", async () => {
  // Mistral 5 Nano strictly accepts low | high | max.
  assert.deepEqual(localModelRequestProfile("mistral-5-nano", "none").bodyExtra.chat_template_kwargs, { reasoning_effort: "low" });
  assert.deepEqual(localModelRequestProfile("mistral-5-nano", "medium").bodyExtra.chat_template_kwargs, { reasoning_effort: "high" });
  assert.deepEqual(localModelRequestProfile("mistral-5-nano", "xhigh").bodyExtra.chat_template_kwargs, { reasoning_effort: "max" });
  // Qwen4-35B-A3B strictly accepts off | low | high | xhigh with preserve_thinking: true and no conflicting enable_thinking.
  assert.deepEqual(localModelRequestProfile("qwen4-35b", "none").bodyExtra.chat_template_kwargs, { reasoning_effort: "off", preserve_thinking: true });
  assert.deepEqual(localModelRequestProfile("qwen4-35b", "medium").bodyExtra.chat_template_kwargs, { reasoning_effort: "high", preserve_thinking: true });
  assert.deepEqual(localModelRequestProfile("qwen4-35b", "max").bodyExtra.chat_template_kwargs, { reasoning_effort: "xhigh", preserve_thinking: true });
  // Muse Glimmer 1.5 strictly accepts low | medium | high | xhigh.
  assert.deepEqual(localModelRequestProfile("muse-glimmer-1.5", "none").bodyExtra.chat_template_kwargs, { reasoning_effort: "low" });
  assert.deepEqual(localModelRequestProfile("muse-glimmer-1.5", "max").bodyExtra.chat_template_kwargs, { reasoning_effort: "xhigh" });
  // Inkling 2 Mini accepts none..max directly.
  assert.deepEqual(localModelRequestProfile("inkling-2-mini", "none").bodyExtra.chat_template_kwargs, { reasoning_effort: "none" });
  assert.deepEqual(localModelRequestProfile("inkling-2-mini", "xhigh").bodyExtra.chat_template_kwargs, { reasoning_effort: "xhigh" });
  assert.throws(() => localModelRequestProfile("mistral-5-nano", "invalid"), /reasoning effort/);

  // verifyLocalModel sends template-safe probe payloads for each new model.
  for (const [modelId, expectedEffort] of [["mistral-5-nano", "low"], ["qwen4-35b", "off"], ["muse-glimmer-1.5", "low"], ["inkling-2-mini", "none"]] as const) {
    await verifyLocalModel({ model: "betterwright-local", modelId, apiKey: "k", baseURL: "http://127.0.0.1:1/v1" }, async (_url, init) => {
      const req = JSON.parse(String(init?.body));
      assert.equal(req.chat_template_kwargs.reasoning_effort, expectedEffort);
      assert.equal(req.chat_template_kwargs.enable_thinking, undefined);
      return Response.json({ choices: [{ message: { tool_calls: [{ function: { name: "betterwright_probe", arguments: JSON.stringify({ color: "red", marker: "local-setup-check" }) } }] } }] });
    });
  }
});

test("new reasoning models preserve reasoning_content across multi-turn harness tool calls", () => {
  const source = `
    import assert from 'node:assert/strict';
    import {mock} from 'bun:test';
    let modelId = 'mistral-5-nano';
    mock.module(${JSON.stringify(path.resolve("dist/src/local-ai-service.js"))}, () => ({
      configuredLocalConnection: async () => ({plan: {modelId, preference: 'balanced'},
        connection: {model: 'betterwright-local', modelId, baseURL: 'http://127.0.0.1:9876/v1', apiKey: 'fixture'}})
    }));
    const {resolveModelSelection, runAgentTask} = await import(${JSON.stringify(path.resolve("dist/src/agent.js"))});
    for (const [id, expectedEffort] of [['mistral-5-nano', 'max'], ['qwen4-35b', 'xhigh'], ['muse-glimmer-1.5', 'xhigh'], ['inkling-2-mini', 'max']]) {
      modelId = id;
      let requests = 0;
      const model = await resolveModelSelection('local', {effort: 'max', fetchImpl: async (_url, init) => {
        const body = JSON.parse(init.body);
        assert.equal(body.chat_template_kwargs.reasoning_effort, expectedEffort);
        if (++requests === 1) return Response.json({choices: [{message: {content: null,
          reasoning_content: 'Thought for ' + id, tool_calls: [{id: 'call-1', type: 'function',
            function: {name: 'browser', arguments: JSON.stringify({code: 'return page.title()'})}}]}, finish_reason: 'tool_calls'}]});
        const previous = body.messages.find(m => m.role === 'assistant');
        assert.equal(previous.reasoning_content, 'Thought for ' + id);
        return Response.json({choices: [{message: {content: 'Title ' + id}, finish_reason: 'stop'}]});
      }});
      const browser = {vault: null, async run() {return {ok: true, result: 'Title ' + id, artifacts: []};}, async close() {}};
      const result = await runAgentTask({model, browser, task: 'Read title', liveView: false});
      assert.equal(result.ok, true);
      assert.equal(result.answer, 'Title ' + id);
      assert.equal(requests, 2);
    }
  `;
  const result = spawnSync(process.execPath, ["--eval", source], { encoding: "utf8", timeout: 30_000 });
  assert.equal(result.status, 0, result.stderr || result.stdout);
});

test("Linux ARM64 hosts, Muse Glimmer 1.5 NVFP4 (vLLM), MoE offload, and KV cache flags work end-to-end", () => {
  // Linux ARM64 (DGX Spark / GB10) selects CUDA 13.5 ARM64 runtime and skips x64 conda libs.
  const arm64Hw = {
    platform: "linux",
    arch: "arm64",
    memory: 128 * GIB,
    gpus: [{ id: "CUDA0", name: "NVIDIA GB10", memory: 128 * GIB, freeMemory: 128 * GIB, backend: "cuda" as const, vendor: "nvidia" as const, compute: 12.1, uuid: "GPU-gb10-arm64" }],
  };
  const armRec = recommendLocalModel(arm64Hw);
  assert.equal(armRec.model.id, "mistral-5-nano");
  assert.equal(llamaRuntimeKey("linux", "cuda", "arm64"), "linuxCudaArm64");
  assert.equal(llamaRuntimeKey("linux", "vulkan", "arm64"), "linuxArm64");
  assert.throws(() => llamaRuntimeKey("linux", "rocm", "arm64"), /ARM64/);
  const armEnv = llamaRuntimeEnvironment("linux", "/tmp/bw-arm", "cuda", "", "arm64");
  assert.ok(armEnv.LD_LIBRARY_PATH?.includes("cudart-llama-b13583-bin-ubuntu-cuda-13.5-arm64"));
  assert.ok(!armEnv.LD_LIBRARY_PATH?.includes("linux-libraries-2"));

  // Muse Glimmer 1.5 NVFP4 on vLLM 0.35.0 uses muse_glimmer parsers and DFlash2 NVFP4 assistant.
  const nvfp4 = recommendLocalModel(hardware(64, 32, "nvidia", "linux", 12), { model: "muse-glimmer-1.5-nvfp4" });
  assert.equal(nvfp4.plan.runtime, "vllm");
  assert.equal(nvfp4.plan.acceleration, "dflash2");
  const nvfp4Args = localServerArguments(nvfp4.plan, 9001, "/tmp/local");
  assert.equal(nvfp4Args[nvfp4Args.indexOf("--reasoning-parser") + 1], "muse_glimmer");
  assert.equal(nvfp4Args[nvfp4Args.indexOf("--tool-call-parser") + 1], "muse_glimmer");
  const spec = JSON.parse(nvfp4Args[nvfp4Args.indexOf("--speculative-config") + 1]);
  assert.equal(spec.method, "dflash");
  assert.ok(spec.model.endsWith("dflash2-assistant"));
  assert.throws(() => recommendLocalModel(hardware(64, 32, "nvidia", "linux", 8.9), { model: "muse-glimmer-1.5-nvfp4" }), /Blackwell/);

  // KV prefix caching is enabled for llama.cpp profiles and omitted for vLLM.
  const llamaProfile = localModelRequestProfile("muse-glimmer-1.5", "medium", "balanced", "llama.cpp");
  assert.equal(llamaProfile.bodyExtra.cache_prompt, true);
  assert.equal(llamaProfile.bodyExtra.id_slot, 0);
  const vllmProfile = localModelRequestProfile("muse-glimmer-1.5-nvfp4", "medium", "balanced", "vllm");
  assert.equal(vllmProfile.bodyExtra.cache_prompt, undefined);
  assert.equal(vllmProfile.bodyExtra.id_slot, undefined);

  // --moe-offload unlocks Mistral 5 Nano on 24 GB GPU + 64 GB+ host RAM with --moe-cache-fit.
  const offload = recommendLocalModel(hardware(96, 24, "nvidia", "linux", 8.9), { model: "mistral-5-nano", moeOffload: true });
  assert.equal(offload.plan.moeOffload, true);
  assert.ok(localServerArguments(offload.plan, 9002, "/tmp/local").includes("--moe-cache-fit"));
  assert.equal(decodeLocalPlan(offload.plan).moeOffload, true);
  assert.throws(() => recommendLocalModel(hardware(32, 24, "nvidia", "linux", 8.9), { model: "mistral-5-nano", moeOffload: true }), /64 GiB/);
  assert.throws(() => recommendLocalModel(hardware(96, 24, "nvidia", "linux", 8.9), { model: "muse-glimmer-1.5", moeOffload: true }), /MoE models/);
});

test("useLocalModel switches offline between verified models and removeLocalModels reclaims disk space", async () => {
  const home = makeTempDir("bw-local-lifecycle-");
  const hw = { ...hardware(64, 24, "nvidia", process.platform === "darwin" ? "darwin" : "linux", 8.9), platform: process.platform, arch: process.arch };
  if (process.platform === "darwin") {
    hw.gpus[0] = { id: "MTL0", name: "Apple M4", memory: 64 * GIB, freeMemory: 64 * GIB, backend: "metal", vendor: "apple", compute: 0, uuid: "" };
  }
  const planA = recommendLocalModel(hw, { model: "ornith-9b", acceleration: "none" }).plan;
  const planB = recommendLocalModel(hw, { model: "inkling-2-mini", acceleration: "none" }).plan;
  const modelA = localModel(planA), modelB = localModel(planB);
  const origA = modelA.files, origB = modelB.files;
  try {
    modelA.files = [artifact];
    modelB.files = [artifact];
    const rtDir = runtimeDirectory(planA, home);
    fs.mkdirSync(rtDir, { recursive: true });
    fs.writeFileSync(path.join(rtDir, process.platform === "win32" ? "llama-server.exe" : "llama-server"), "fixture");
    fs.writeFileSync(path.join(rtDir, ".ready"), LLAMA_VERSION);
    for (const plan of [planA, planB]) {
      const dir = modelDirectory(plan, home);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, artifact.name), bytes);
    }
    writeLocalJson(path.join(localRoot(home), "selection.json"), planA);

    // Offline switch to planB succeeds with zero downloads and updates selection.json.
    const switched = await useLocalModel({ model: "inkling-2-mini", acceleration: "none" }, home, {
      detect: async () => hw,
      status: async () => ({ running: false, ready: false }),
    });
    assert.equal(switched.plan.modelId, "inkling-2-mini");
    assert.equal(readLocalPlan(home)?.modelId, "inkling-2-mini");

    // Refuses to switch when a different model is currently running.
    await assert.rejects(useLocalModel({ model: "ornith-9b", acceleration: "none" }, home, {
      detect: async () => hw,
      status: async () => ({ running: true, ready: true, planId: localPlanId(planB) }),
    }), /local stop/);

    // removeLocalModels --unused removes ornith-9b while retaining active inkling-2-mini.
    const unused = await removeLocalModels({ unused: true }, home, { status: async () => ({ running: false, ready: false }) });
    assert.ok(unused.removed.some(item => item.startsWith("ornith-9b/")));
    assert.ok(unused.reclaimedBytes >= bytes.length);
    assert.ok(fs.existsSync(modelDirectory(planB, home)));
    assert.ok(!fs.existsSync(modelDirectory(planA, home)));

    // Refuses to remove the currently running active model.
    await assert.rejects(removeLocalModels({ model: "inkling-2-mini" }, home, {
      status: async () => ({ running: true, ready: true, planId: localPlanId(planB) }),
    }), /currently running/);

    // Removing the active model when stopped clears selection.json.
    const removedActive = await removeLocalModels({ model: "inkling-2-mini" }, home, { status: async () => ({ running: false, ready: false }) });
    assert.deepEqual(removedActive.removed, ["inkling-2-mini"]);
    assert.equal(removedActive.clearedSelection, true);
    assert.equal(readLocalPlan(home), null);
  } finally {
    modelA.files = origA;
    modelB.files = origB;
  }
});

test("local models catalog summary and CLI report hardware fit cleanly", () => {
  const summary = localCatalogSummary(hardware(128, 96, "nvidia", "linux", 12));
  const ids = summary.map(entry => entry.id);
  for (const id of ["mistral-5-nano", "muse-glimmer-1.5", "qwen4-35b", "inkling-2-mini", "ornith-9b"]) {
    assert.ok(ids.includes(id), `missing ${id}`);
  }
  assert.equal(summary.find(entry => entry.recommended)?.id, "mistral-5-nano");
  const qwen4 = summary.find(entry => entry.id === "qwen4-35b");
  assert.ok(qwen4?.fits && qwen4.vramGiB && qwen4.downloadGiB && qwen4.downloadGiB > qwen4.vramGiB);

  const home = makeTempDir("bw-local-models-cli-");
  const cli = spawnSync(process.execPath, ["dist/bin/betterwright.js", "local", "models", "--json"], { encoding: "utf8", env: { ...process.env, BETTERWRIGHT_HOME: home } });
  assert.equal(cli.status, 0, cli.stderr);
  const parsed = JSON.parse(cli.stdout);
  assert.ok(Array.isArray(parsed.models) && parsed.models.some((m: { id: string }) => m.id === "mistral-5-nano"));
});

test("space-separated --context parses cleanly, useLocalModel rolls back on failed readiness, and saved Vulkan plans switch offline", async () => {
  const cli = spawnSync(process.execPath, [path.resolve("dist/bin/betterwright.js"), "local", "plan", "--context", "65536", "--json"], { encoding: "utf8" });
  assert.notEqual(cli.stdout.trim(), "");
  assert.doesNotMatch(cli.stdout + cli.stderr, /Use betterwright local setup/);

  // Rollback: failed readiness check restores prior selection.json.
  const home = makeTempDir("bw-local-use-rollback-");
  const hw = { ...hardware(64, 32, "nvidia", process.platform === "darwin" ? "darwin" : "linux", 12), platform: process.platform, arch: process.arch };
  if (process.platform === "darwin") {
    hw.gpus[0] = { id: "MTL0", name: "Apple M4", memory: 64 * GIB, freeMemory: 64 * GIB, backend: "metal", vendor: "apple", compute: 0, uuid: "" };
  }
  const recA = recommendLocalModel(hw, { model: "ornith-9b", acceleration: "none" });
  const recB = recommendLocalModel(hw, { model: "inkling-2-mini", acceleration: "none" });
  const selectionFile = path.join(localRoot(home), "selection.json");
  writeLocalJson(selectionFile, recA.plan);
  const rtDir = runtimeDirectory(recB.plan, home);
  fs.mkdirSync(rtDir, { recursive: true });
  fs.writeFileSync(path.join(rtDir, process.platform === "win32" ? "llama-server.exe" : "llama-server"), "fixture");
  fs.writeFileSync(path.join(rtDir, ".ready"), "b00000-stale");
  for (const { artifact: file, directory } of localInstallArtifacts(recB.plan, home)) {
    fs.mkdirSync(directory, { recursive: true });
    fs.writeFileSync(path.join(directory, file.name), "stub");
  }
  await assert.rejects(
    useLocalModel({ model: "inkling-2-mini", acceleration: "none" }, home, {
      detect: async () => hw,
      status: async () => ({ running: false, ready: false }),
      verify: async () => true,
    }),
    /runtime verification failed/i,
  );
  assert.equal(readLocalPlan(home)?.modelId, recA.plan.modelId);

  // Saved plan reuse: Vulkan-installed muse-glimmer-1.5 switches even when native detection reports ROCm.
  const amdHome = makeTempDir("bw-local-use-vulkan-");
  const vulkanHw = { platform: "linux", arch: "x64", memory: 64 * GIB,
    gpus: [{ id: "Vulkan0", name: "AMD RX 7900 XTX", memory: 24 * GIB, freeMemory: 24 * GIB, backend: "vulkan" as const, vendor: "amd" as const, compute: 0, uuid: "" }] };
  const rocmHw = { platform: "linux", arch: "x64", memory: 64 * GIB,
    gpus: [{ id: "ROCm0", name: "AMD Instinct", memory: 24 * GIB, freeMemory: 24 * GIB, backend: "rocm" as const, vendor: "amd" as const, compute: 0, uuid: "", gfx: "gfx90a" }] };
  const savedVulkan = recommendLocalModel(vulkanHw, { model: "muse-glimmer-1.5", acceleration: "none" }).plan;
  const savedModel = localModel(savedVulkan), origFiles = savedModel.files;
  try {
    savedModel.files = [artifact];
    writeLocalJson(path.join(localRoot(amdHome), "plans", `${localPlanId(savedVulkan)}.json`), savedVulkan);
    const vRtDir = runtimeDirectory(savedVulkan, amdHome);
    fs.mkdirSync(vRtDir, { recursive: true });
    fs.writeFileSync(path.join(vRtDir, "llama-server"), "fixture");
    fs.writeFileSync(path.join(vRtDir, ".ready"), LLAMA_VERSION);
    const vModelDir = modelDirectory(savedVulkan, amdHome);
    fs.mkdirSync(vModelDir, { recursive: true });
    fs.writeFileSync(path.join(vModelDir, artifact.name), bytes);
    const switched = await useLocalModel({ model: "muse-glimmer-1.5" }, amdHome, {
      detect: async () => rocmHw,
      status: async () => ({ running: false, ready: false }),
    });
    assert.equal(switched.plan.gpu.backend, "vulkan");
    assert.equal(readLocalPlan(amdHome)?.modelId, "muse-glimmer-1.5");
  } finally {
    savedModel.files = origFiles;
  }

  // MoE offload setup preserves reduced GPU VRAM budget instead of rejecting on full weight size.
  const offloadHome = makeTempDir("bw-local-moe-setup-");
  const offloadHw = hardware(96, 24, "nvidia", "linux", 8.9);
  const offloadRec = await setupLocalAI({ model: "mistral-5-nano", acceleration: "none", moeOffload: true }, offloadHome, quiet, {
    detect: async () => offloadHw,
    installLlama: async () => "/fake/llama-server",
    probe: async () => "  CUDA0: nvidia test GPU (24576 MiB, 24576 MiB free)",
    disk: async () => ({ available: 200 * GIB, required: 60 * GIB }),
    installRuntime: async () => "/fake/llama-server",
    download: async () => "/fake/weights.gguf",
    connect: async () => ({ baseURL: "http://127.0.0.1:1/v1", apiKey: "k", model: "betterwright-local", modelId: "mistral-5-nano", started: true }),
    verify: async () => {},
    status: async () => ({ running: false, ready: false }),
  });
  assert.equal(offloadRec.plan.moeOffload, true);
  assert.ok(offloadRec.vramBytes < 24 * GIB);
});

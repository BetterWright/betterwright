# One-command local AI for the harness

After installing BetterWright and its browser, run:

```bash
betterwright --local
betterwright exec "Open example.com and summarize the page"
```

The first command detects the accelerator, chooses a reviewed model and quant,
installs a private inference runtime, downloads verified model files, and checks
image understanding plus parsed tool calls. Only a successful check selects
`local` as the default for `betterwright` and `betterwright exec`.

This configures BetterWright's own agent harness. The skill, MCP server, browser
SDK, and `betterwright run` continue to use the models chosen by their host agents.
An explicit `--model`, `BETTERWRIGHT_MODEL`, or custom endpoint still takes
precedence. Use `--model local` to return to the managed model.

## Hardware and recommendations

Setup uses a single accelerator with enough memory; it does not add together
small GPUs or silently offload main transformer layers to the CPU. Both system
memory and usable accelerator memory must exceed 8 GiB. Existing GPU drivers are
required. Setup checks that the selected runtime can use the accelerator before
downloading model weights, and reports a repairable error when a driver is
missing.

| Hardware | Default (`balanced` / `quality`) | Speed (`--preference speed`) | Runtime & context |
| --- | --- | --- | --- |
| 64+ GiB discrete GPUs (H100/A100 80 GB, RTX PRO 6000 96 GB, H200, MI300X) | Mistral 5 Nano Preview (`UD-Q8_K_XL` at 90+ GiB / `quality`, `UD-Q4_K_XL` at 64–89 GiB) with MTP sidecar | Qwen4-35B-A3B (`UD-Q4_K_XL`, 3B active) with DFlash2 | llama.cpp (CUDA / ROCm / Vulkan), 128K |
| Apple Silicon with 96–128+ GiB unified memory | Mistral 5 Nano Preview (`UD-Q4_K_XL` / `UD-Q8_K_XL`) with MTP sidecar | Qwen4-35B-A3B (`UD-Q4_K_XL`) with DFlash2 | llama.cpp (Metal), 128K |
| 48 GiB discrete GPUs (RTX 6000 Ada, L40S) & 64 GiB Apple Silicon | Muse Glimmer 1.5 30B (`UD-Q6_K_XL` / `Q8_0`) with DFlash2 | Qwen4-35B-A3B (`UD-Q4_K_XL`) with DFlash2 | llama.cpp (CUDA / Metal / Vulkan), 128K |
| 32 GiB discrete GPUs (RTX 5090 Linux/Windows, AMD 32 GB) & 48 GiB Apple Silicon | Muse Glimmer 1.5 30B (`UD-Q5_K_XL`) with DFlash2 | Qwen4-35B-A3B (`UD-Q4_K_XL`) with DFlash2 | llama.cpp (CUDA / Metal / Vulkan), 64K |
| 24 GiB discrete GPUs (RTX 4090, RTX 3090, A10G, Radeon 7900 XTX) & 32–36 GiB Apple Silicon | Muse Glimmer 1.5 30B (`UD-Q4_K_XL`, near-lossless QAT INT4) with DFlash2 | Qwen4-35B-A3B (`UD-Q3_K_XL` / `UD-IQ3_S`) with DFlash2 | llama.cpp (CUDA / Metal / Vulkan), 64K |
| Linux x64, AMD Instinct (24–63 GiB ROCm) | Qwen4-35B-A3B (`UD-IQ3_S`–`Q8_0`) with DFlash2 | Qwen4-35B-A3B with DFlash2 | llama.cpp `b13468` (ROCm 10.0), 64K–128K |
| 16 GiB discrete GPUs (RTX 4080, AMD 16 GB, Intel Arc 16 GB) & 24 GiB Apple Silicon | Inkling 2 Mini (`IQ3_S` GSQ-RCO) with DSpark | Inkling 2 Mini (`IQ3_S`) with DSpark | llama.cpp (CUDA / Metal / Vulkan), 64K (32K on 24 GiB Mac) |
| 12 GiB discrete GPUs & 16 GiB Apple Silicon | Ornith-1.5-9B (`Q6_K` / `Q4_K_M`) with built-in MTP | Ornith-1.5-9B (`Q4_K_M`) with MTP | llama.cpp (CUDA / Metal / Vulkan), 32K |
| 8 GiB or less system or accelerator memory; CPU-only | No recommendation | No recommendation | No model installed |

All four new models (`mistral-5-nano`, `muse-glimmer-1.5`, `qwen4-35b`, and
`inkling-2-mini`) are natively multimodal (text + vision), support 1M-token
native context windows with hybrid/sliding-window attention, and run across
CUDA, Metal, Vulkan, and (except `muse-glimmer-1.5` vision) ROCm using the
managed `llama.cpp` runtime — with no 30 GiB Python/vLLM environment required
for the defaults.

Linux x64/ARM64 and Windows x64 try CUDA for NVIDIA and fall back to Vulkan
when CUDA is unavailable. Linux x64 CUDA downloads official pinned `llama.cpp`
`b13583` Ubuntu CUDA 12.8 binaries and matching `cudart` libraries plus private
GNU/Vulkan/zstd libraries (`linux-libraries-2`); Linux ARM64 (DGX Spark / GB10
/ Grace-Blackwell) uses official `llama.cpp` `b13583` Ubuntu CUDA 13.5 ARM64
(and Vulkan ARM64 fallback) tarballs. Neither needs Docker or a system CUDA
toolkit. Windows CUDA uses `llama.cpp` `b13583` CUDA 13.5 binaries. macOS Apple
Silicon uses `b13583` Metal. AMD Radeon and compatible Intel GPUs use `b13583`
Vulkan. Supported AMD Instinct families (MI100/MI200/MI300/MI350) use
`llama.cpp` `b13468` (the latest release shipping official Ubuntu ROCm 10.0
tarballs, which supports `mistral-5-nano`, `qwen4-35b`, `inkling-2-mini`, and
legacy GGUF models) with a private, checksummed AMD ROCm 10.0 SDK selected
from kernel-reported GPU architecture and VRAM.

On Linux x64 Blackwell GPUs (24+ GiB VRAM), `--model muse-glimmer-1.5-nvfp4`
runs Meta's official NVFP4 checkpoint plus its NVFP4 DFlash-2 assistant on
managed `vLLM 0.35.0` (with `--reasoning-parser muse_glimmer` and
`--tool-call-parser muse_glimmer`). Legacy profiles (`qwen-27b` vLLM
NVFP4/FP8, `qwen-27b-gsq`, `qwen-27b-escha`, `nex-mini`, `ornith-35b`, and
`ornith-9b`) also remain in the reviewed catalog for explicit `--model`
overrides and compatibility with existing saved selections.

On `llama.cpp` models, BetterWright enables KV prefix caching (`cache_prompt:
true`, `id_slot: 0`) so repeated browser-turn system prompts and history reuse
computed KV state across turns. On discrete 24–48 GiB GPUs with 64+ GiB host
RAM, passing `--moe-offload` enables `--moe-cache-fit` to run `mistral-5-nano`
with routed MoE experts cached in host RAM (automatic defaults always remain
fully VRAM-resident).

### Preferences, quantization floor, and lazy n-gram mapping

- `--preference balanced` (default) picks the highest fitting quant up to 6-bit
  (or 8-bit on 90+ GiB hardware).
- `--preference quality` allows up to 8-bit (`UD-Q8_K_XL` / `Q8_0`) wherever it
  fits with context headroom.
- `--preference speed` prefers `qwen4-35b` (3B active MoE) on 24+ GiB hardware
  with at least 16 GiB system RAM, and caps GGUF quants at 4-bit.
- Every catalog model keeps a 3-bit floor except the explicitly reviewed
  `qwen-27b-escha` W2 exception. Insufficient memory is an error, never a
  silent drop to a lower-quality quant.
- **`qwen4-35b` per-layer n-gram table (engram):** Qwen4-35B-A3B stores its
  20.5B per-layer n-gram lookup table in shard 2 (`-00002-of-00002.gguf`,
  10.7–20.3 GiB). BetterWright launches `llama-server` with
  `--load-mode mmap --lazy-mode on --override-tensor per_layer_token_embd=CPU`
  so the table is lazy-mapped from disk/RAM instead of consuming GPU VRAM.
  Free-VRAM checks budget only GPU-resident weights, vision projector, draft
  head, and KV/compute headroom, while disk checks budget the full download.

### Speculative decoding

Setup selects compatible speculative decoding automatically across all
`llama.cpp` platforms (CUDA, Metal, Vulkan, ROCm):

| Model / runtime | Automatic acceleration | Draft mechanism |
| --- | --- | --- |
| Mistral 5 Nano Preview (`mistral-5-nano`) | `mtp` (when sidecar fits headroom) | Pinned 3.29 GiB Q8_0 MTP sidecar (`--spec-type draft-mtp --spec-draft-model ... --spec-draft-n-max 3`) |
| Muse Glimmer 1.5 30B (`muse-glimmer-1.5`) | `dflash2` | Pinned Q4_K_M (1.75 GiB) or Q8_0 (2.76 GiB) DFlash2 block-diffusion drafter (`--spec-type draft-dflash2 --spec-draft-n-max 15`) |
| Qwen4-35B-A3B (`qwen4-35b`) | `dflash2` (also supports `--acceleration mtp`) | Pinned 0.40 GiB Q8_0 DFlash2 drafter (`--spec-type draft-dflash2 --spec-draft-n-max 7`), or built-in Dec 7 MTP (`--spec-type draft-mtp --spec-draft-n-max 3`) |
| Inkling 2 Mini (`inkling-2-mini`) | `dspark` | Pinned 0.38–0.47 GiB Q8_0 DSpark Markov drafter (`--spec-type draft-dspark --spec-draft-n-max 3`) |
| Ornith 9B / 35B, Qwen 27B GSQ / Escha | `mtp` | Bundled native MTP heads |
| Qwen 27B vLLM (`--model qwen-27b`) | `dflash2` (48+ GiB) / `mtp` (32 GiB) | Inco AI BF16 DFlash2 drafter or built-in MTP |
| Nex-N2.5-mini (`--model nex-mini`) | `none` | Published weights omit MTP tensors |

For a first installation using `auto`, setup compares the candidate with ordinary
decoding on three short synthetic JSON, code, and browser-workflow prompts. It
keeps the candidate only when average output throughput improves by more than
5%; otherwise it selects ordinary decoding. The result is saved and reused.
Existing selections are never stopped for automatic benchmarking. Explicit
`mtp`, `dflash2`, or `dspark` overrides skip this comparison while retaining the
vision/tool-call readiness check.

Use `--acceleration auto|none|mtp|dflash2|dspark` to override the automatic
choice. Draft sidecars are downloaded only when that acceleration is selected.
Stop the runtime before changing acceleration.

### Reasoning effort and chat templates

BetterWright maps `--effort none|low|medium|high|xhigh|max` to each model's
verified Jinja chat-template vocabulary and preserves `reasoning_content` across
multi-turn tool calls:

| Model | Template `reasoning_effort` values | Default effort | Multi-turn reasoning preservation |
| --- | --- | --- | --- |
| `mistral-5-nano` | `low`, `high`, `max` (`none` maps to `low`, `medium` to `high`, `xhigh` to `max`) | `high` (`low` for `speed`) | Preserved |
| `qwen4-35b` | `off`, `low`, `high`, `xhigh` (`none` maps to `off`, `medium` to `high`, `max` to `xhigh`) with `preserve_thinking: true` | `high` (`low` for `speed`) | Preserved |
| `muse-glimmer-1.5` | `low`, `medium`, `high`, `xhigh` (`none` maps to `low`, `max` to `xhigh`) | `medium` (`low` for `speed`) | Preserved |
| `inkling-2-mini` | `none`, `low`, `medium`, `high`, `xhigh`, `max` | `medium` (`low` for `speed`) | Preserved |
| `qwen-27b-gsq`, `qwen-27b-escha` | `enable_thinking` + `low`/`medium`/`xhigh` | `none` (thinking off) | Preserved |

## Choices and lifecycle

```bash
betterwright --local --preference speed
betterwright --local --preference quality
betterwright --local --model mistral-5-nano --quant UD-Q4_K_XL
betterwright --local --model mistral-5-nano --moe-offload
betterwright --local --model qwen4-35b --context 131072
betterwright --local --model muse-glimmer-1.5 --acceleration dflash2
betterwright --local --model muse-glimmer-1.5-nvfp4
betterwright --local --model inkling-2-mini --acceleration dspark
betterwright local models
betterwright local models --json
betterwright local use qwen4-35b
betterwright local rm --unused
betterwright local rm ornith-9b
betterwright local plan --json
betterwright local status --json
betterwright local stop
betterwright local start
```

`local setup` is equivalent to `--local`. Model overrides are `mistral-5-nano`,
`muse-glimmer-1.5`, `muse-glimmer-1.5-nvfp4`, `qwen4-35b`, `inkling-2-mini`,
`ornith-9b`, `ornith-35b`, `nex-mini`, `qwen-27b`, `qwen-27b-gsq`, and
`qwen-27b-escha`. Context overrides accept `--context 32768|65536|131072` up to
each model's managed cap (128K for the new 1M-context models, 64K for legacy
models). `local use <model>` switches `selection.json` between already-downloaded,
SHA-256-verified models with zero network traffic; `local rm <model> | --unused | --all`
reclaims disk space without deleting a running model.

`local models` and `local plan` are read-only estimates from native hardware
information. On a Vulkan-only host without native NVIDIA information, run
setup to install the small runtime and enumerate actual devices.

`local stop` releases model memory while keeping downloaded files and the
selection. A later harness task starts it again automatically. Stop a running
model before choosing a different one. Repeating setup reuses checksum-verified
files, resumes partial downloads, and reruns the readiness check. A failed setup
preserves the previous selection. Concurrent setup/start attempts are locked,
and stop waits for an in-progress startup before releasing model memory. An
invalid saved selection produces an explicit repair error; it never silently
redirects a local task to a configured cloud provider.

Installation lives under `~/.betterwright/local-ai` (or
`BETTERWRIGHT_HOME/local-ai`). Model downloads range from roughly 6 GiB
(`ornith-9b`) to 60 GiB (`mistral-5-nano` `UD-Q8_K_XL` with vision and MTP).
Legacy vLLM or Escha Python installations additionally reserve 30 GiB;
`llama.cpp` needs much less. To remove the installation, stop it, then delete
the `local-ai` directory.

Every fresh model load rechecks the catalog SHA-256 hashes. The inference API
binds only to `127.0.0.1`, uses a randomly generated private key, and has a
separate authenticated supervisor for start/status/stop. Status output omits the
key. Runtime output is in `local-ai/runtime.log`. Subsequent inference loads
local weights with Hugging Face offline mode enabled.

## Model provenance and validation

The catalog pins repository revisions, byte sizes, and SHA-256 hashes. Downloads
stream to resumable partial files, are verified, then atomically installed.
Runtime archives are also versioned and checksummed. No model repository code
is executed with `trust_remote_code`.

- [Mistral 5 Nano Preview (`NemoChonk-Nano-95B-A7B-Preview`)](https://huggingface.co/mistralai/NemoChonk-Nano-95B-A7B-Preview),
  using [Unsloth's Dynamic GGUFs, vision projectors, and Q8_0 MTP sidecar](https://huggingface.co/unsloth/NemoChonk-Nano-95B-A7B-Preview-GGUF).
- [Muse Glimmer 1.5 30B](https://huggingface.co/meta-models/Muse-Glimmer-1.5-30B),
  using [Unsloth's Dynamic GGUFs, vision projectors, and DFlash2 drafters](https://huggingface.co/unsloth/Muse-Glimmer-1.5-30B-GGUF)
  plus Meta's official [NVFP4 checkpoint](https://huggingface.co/meta-models/Muse-Glimmer-1.5-30B-NVFP4)
  and [NVFP4 DFlash-2 assistant](https://huggingface.co/meta-models/Muse-Glimmer-1.5-30B-NVFP4-assistant)
  for vLLM 0.35.0 on Blackwell GPUs.
- [Qwen4-35B-A3B](https://huggingface.co/Qwen/Qwen4-35B-A3B),
  using [Unsloth's Dynamic GGUFs, vision projector, built-in MTP, and Q8_0 DFlash2 drafter](https://huggingface.co/unsloth/Qwen4-35B-A3B-GGUF).
- [Inkling 2 Mini](https://huggingface.co/thinkingmachines/Inkling-2-Mini),
  using [ISTA-DASLab's GSQ-RCO IQ3_S GGUF](https://huggingface.co/ISTA-DASLab/Inkling-2-Mini-GSQ-RCO-GGUF)
  and [Unsloth's Dynamic GGUFs with DSpark drafters](https://huggingface.co/unsloth/Inkling-2-Mini-GGUF).
- Legacy profiles:
  [Nex-N2.5-mini](https://huggingface.co/bartowski/nex-agi_Nex-N2.5-mini-GGUF),
  [Ornith 9B](https://huggingface.co/ornith-ai/Ornith-1.5-9B-GGUF),
  [Ornith 35B-A3B](https://huggingface.co/ornith-ai/Ornith-1.5-35B-A3B-GGUF),
  [Unsloth Qwen3.8-27B NVFP4](https://huggingface.co/unsloth/Qwen3.8-27B-NVFP4),
  [Qwen3.8-27B FP8](https://huggingface.co/Qwen/Qwen3.8-27B-FP8),
  [Inco AI DFlash2](https://huggingface.co/incoai/Qwen3.8-27B-DFlash2),
  [GSQ-RCO IQ3_S](https://huggingface.co/ISTA-DASLab/Qwen3.8-27B-GSQ-RCO-GGUF),
  and [Escha W2 Vision](https://huggingface.co/ProCreations/Qwen3.8-27B-Escha-W2-Vision).
- [llama.cpp speculative decoding](https://github.com/ggml-org/llama.cpp/blob/b13583/docs/speculative.md).

Maintainers can run `bun run build:harness` followed by
`bun research/verify-local-ai-catalog.ts` to verify every model and draft pin
against its immutable Hugging Face revision without downloading weights.

Automated tests cover the hardware/quant matrix, VRAM vs lazy-mapped engram
accounting, DFlash2/DSpark/MTP sidecar argument generation, Jinja-safe
reasoning-effort mapping, multi-turn `reasoning_content` preservation, download
corruption and resume, setup failure behavior, private service lifecycle, and
process-ID reuse. Each live installation performs its own vision/tool-call check
before changing the harness default. See [local-ai-27b-validation.md](local-ai-27b-validation.md)
for the earlier compact 27B physical validation record.

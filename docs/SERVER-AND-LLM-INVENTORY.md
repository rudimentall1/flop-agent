# Server and LLM Inventory

**Snapshot date:** 2026-12-19 (server local time)  
**Host:** `Gensyn2.play2go.cloud`  
**Collection method:** read-only host inspection; no services, models, wallets, or transactions were changed.

## Host

| Item | Observed value |
|---|---|
| OS | Ubuntu 22.04.5 LTS (Jammy Jellyfish) |
| Kernel | Linux 5.15.0-190-generic |
| Architecture | x86_64 |
| Virtualization | KVM virtual machine |
| CPU | AMD Ryzen 9 5950X 16-Core Processor (virtualized CPU model) |
| vCPU visible to guest | 16 CPUs / 16 online; 16 cores reported, 1 thread per core |
| RAM | 47 GiB total; 11 GiB used; 35 GiB available at collection time |
| Swap | 15 GiB total; 277 MiB used at collection time |
| Root disk | 400G virtual block device (`/dev/vda`), ext4 root partition (`/dev/vda2`) |
| Root filesystem | 394G total, 115G used, 260G available (31% used) |
| NVIDIA tooling | `nvidia-smi` is not installed; no NVIDIA GPU was reported by this check. This is not a full PCI-device inventory. |

The CPU model is what the guest OS reports; because the host is virtualized, it does not independently establish the physical host's complete CPU topology.

## Local Ollama models

Ollama is installed and its systemd service was `active` at collection time. `ollama list` reported these locally available models:

| Model tag | Reported model size |
|---|---:|
| `qwen3:4b` | 2.5 GB |
| `qwen3:14b` | 9.3 GB |
| `qwen3:8b` | 5.2 GB |
| `qwen2.5:3b` | 1.9 GB |
| `qwen2.5:0.5b` | 397 MB |
| `qwen2.5-coder:3b` | 1.9 GB |

`ollama ps` returned no loaded/running model at the time of inspection. The list establishes that model artifacts are installed locally; it does not establish that the FLOP agent currently routes inference through Ollama or that each model has been benchmarked for this workload.

## FLOP network models (not local Ollama inventory)

Project checkpoints and inventory documents also reference the FLOP network's remote model families: Qwen3 1.7B, 4B, 8B, and 14B. These are remote miner/model options and must not be confused with the locally installed Ollama models above. The project checkpoint records a Qwen3-14B route that was verified read-only but later expired; it explicitly requires fresh discovery before treating that route as available. Network availability, miner endpoints, fees, and reliability are time-dependent.

## Scope and caveats

- This is a point-in-time inventory, not a continuous monitor.
- RAM, disk usage, service state, and loaded-model state can change after collection.
- No inference request, paid operation, blockchain transaction, service restart, or model download was performed.
- No API keys, tokens, credentials, or environment secrets are included.
- The inventory documents observed host facts separately from remote FLOP network model references.

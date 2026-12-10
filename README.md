# q4chat

An independent terminal client for OpenAI-compatible model endpoints. Use Node.js 22.18 or newer.

```sh
npm install -g q4chat
q4chat config set --base-url http://127.0.0.1:11434/v1 --model qwen4:35b-a3b
q4chat models
q4chat ask "Explain mixture of experts."
q4chat chat
```

Use `/exit` to leave the terminal chat. Pipe text into `ask` or use `--json` for the full nonstreaming completion envelope. For backends that reject streaming usage options, pass `--no-stream-usage`.

## Accounts and credentials

`q4chat login` authorizes a terminal on the same machine as your browser when hosted CLI authorization is available. Compare the code in the browser with the terminal before approving. For an existing key, `q4chat login --key-stdin` checks endpoint connectivity and saves the key locally in a user-only file, bound to that exact base URL. `q4chat logout` removes that saved key. To avoid saving it, set `Q4CHAT_API_KEY` in your environment with `Q4CHAT_BASE_URL` when using a custom base. `usage` and `balance` read the hosted account endpoints when enabled.

## Agent integrations

`q4chat connect qwen-code` and `q4chat connect opencode` show a provider fragment without editing files. Supply `--apply` when ready. For automated runs, `--apply --yes` explicitly confirms the change. Set the named credential environment variable before applying. Use a dedicated `--env-key` or bind `Q4CHAT_API_KEY` to the endpoint with `Q4CHAT_BASE_URL`. The connection check requests a harmless tool call and verifies its returned name. The CLI does not run that tool. Existing model IDs and provider IDs are protected from overwrite. For JSONC configurations, copy the preview manually.

Restore with `q4chat connect restore --backup <receipt>`. If the configuration changed after installation, the receipt is still available for manual recovery.

## Benchmark

`q4chat benchmark --runs 3 --max-tokens 128` reports first visible token latency, total latency, and upstream usage when provided. Generation throughput is an estimate based on reported completion tokens and the interval between the first and last visible text chunks. It can include reasoning tokens and is omitted when it cannot be measured.

Use `q4chat compare MODEL_A MODEL_B --runs 3 --prompt "Explain mixture of experts."` for a side-by-side run against one endpoint.

[Setup instructions](https://qwen4.chat/install.md) · [Developer API](https://qwen4.chat/api)

## Run Qwen4 on your Mac

The local commands are available in q4chat 0.3.0 and later.

```sh
npm install -g q4chat
q4chat local pull qwen4-35b-a3b-mlx-4bit
q4chat local setup --model qwen4-35b-a3b-mlx-4bit
q4chat local chat
```

Use native ARM64 Node.js 22.18 or newer on macOS 15 or newer. The release uses 32.18 GB of MLX 4-bit files from a pinned Hugging Face commit. The runnable profile requires 48 GB of unified memory and uses a 4,096-token context. See the [Local Setup guide](https://qwen4.chat/local#q4chat) for the tested hardware.

`setup --model-dir /path/to/checkpoint` verifies and reuses an existing directory. q4chat also checks the Hugging Face cache and reuses verified files in its own store. Rerun an interrupted command to resume it. `setup --dflash` enables the separately verified RadixArk DFlash2 draft, which adds about 790 MB. Run setup without that flag to return to the baseline.

### Local OpenAI-compatible API

```sh
q4chat local serve --port 8088
```

The endpoint is `http://127.0.0.1:8088/v1`. Run `q4chat local key` to read the machine's local Bearer key. Use `qwen4-35b-a3b` as the HTTP model ID. Text replies and streaming are supported. For example, in a second terminal:

```sh
curl --fail-with-body http://127.0.0.1:8088/v1/models \
  -H "Authorization: Bearer $(q4chat local key)"
```

The first `serve` installs the pinned adapter and Python environment. Subsequent runs use local files. Ctrl-C stops the server and the model process. Model files, the API key, and replies are handled on your machine.

### Upstream software

- [nanoattention release and licenses](https://github.com/justrach/nanoattention/releases/tag/v0.3.76) and [Qwen4 adapter source](https://github.com/justrach/nanoattention/tree/beca3c5560541bbbb98a94ff1c026d2e538391ff/tools)
- [aria2 1.37.0 and its license](https://github.com/aria2/aria2/tree/release-1.37.0) and [corresponding source and build instructions for the q4chat binary](https://qwen4.chat/downloads/aria2c-1.37.0-source.tar.gz)
- [Python Build Standalone](https://github.com/astral-sh/python-build-standalone/releases/tag/20261208) and [MLX weights at the pinned revision](https://huggingface.co/mlx-community/Qwen4-35B-A3B-4bit/tree/8f55c0174eea7d6ee46ccaefdc1b59b219800209)

## Run Qwen4 on NVIDIA DGX Spark

The Spark backend is in the 0.4.0 release candidate. Use one 128 GB Spark with a GB10, native Linux ARM64 Node.js 22.18+, curl, and a local Docker daemon configured for NVIDIA GPU access. From this source checkout:

```sh
npm install -g .
q4chat local pull qwen4-35b-a3b-fp8
q4chat local setup --model qwen4-35b-a3b-fp8
q4chat local chat
```

On Spark, `local setup` selects the FP8 checkpoint by default. It checks GPU access, prepares the pinned vLLM image, verifies the model files and runs an authenticated test completion. The checkpoint uses 60.2 GB, the compressed ARM64 image uses another 11 GB, and Docker needs additional space for extracted layers and compilation caches. Initial compilation can take several minutes. Interrupted pulls can be resumed with the same command. To use an existing checkpoint, run `q4chat local setup --model-dir /path/to/checkpoint`.

Hardware checks on a single 128 GB DGX Spark (Ubuntu 24.04.4 LTS, driver 580.178.04, Docker 29.2.1 and Node.js 22.18.0) covered authenticated text, streaming, parsed tool calls and multi-turn chat.

The NVIDIA experimental FP8 profile uses automatic context sizing, up to four sequences, FP8 KV cache and three-token MTP speculative decoding. q4chat pins the measured image and checkpoint revisions. [NVIDIA recipe](https://github.com/NVIDIA/local-ai-inference-recipes/blob/acef2a320c22eb3e1b530e5315253c0dc8932d25/models/qwen/qwen4-35b-a3b/dgx-spark/linux/vllm/fp8/recipe.yaml) · [Measurement and revisions](https://github.com/NVIDIA/local-ai-inference-recipes/blob/acef2a320c22eb3e1b530e5315253c0dc8932d25/models/qwen/qwen4-35b-a3b/dgx-spark/linux/vllm/fp8/performance.yaml)

```sh
q4chat local serve --port 8088
# In a second terminal
curl --fail-with-body http://127.0.0.1:8088/v1/models \
  -H "Authorization: Bearer $(q4chat local key)"
```

Use `qwen4-35b-a3b` for the HTTP model ID. q4chat holds the host loopback port and forwards requests to vLLM over a private, per-container Unix socket. Each command keeps using the Docker daemon it selected at startup. `local chat` can attach to a matching running service, including one on a custom port. Restart a service launched by an older version once before attaching. When started independently, chat opens a private service and releases it on exit. Ctrl-C releases a foreground service. The model and key live under `$XDG_DATA_HOME/q4chat/local` (default `~/.local/share/q4chat/local`), or `Q4CHAT_LOCAL_DIR`. The build cache persists in a Docker volume.

### Isolated networks and on-device acceptance

Stage these artifacts on an approved connected Linux ARM64 machine with Docker, the Hugging Face CLI and a checkout of this source. The `hf download` command creates a portable directory with the pinned checkpoint.

```sh
npm pack
image=vllm/vllm-openai@sha256:63a160daa7b2c7eac713d2097c6d84d52d4ccf9a935788acdd610a563d39d286
docker pull --platform linux/arm64 "$image"
docker tag "$image" q4chat/spark-vllm:63a160da-arm64
docker save -o spark-vllm-arm64.tar q4chat/spark-vllm:63a160da-arm64
hf download Qwen/Qwen4-35B-A3B-FP8 --revision 4d35041fcd017a5608bd83bb65388757919d029c --local-dir qwen4-fp8
sha256sum q4chat-0.4.0-rc.2.tgz spark-vllm-arm64.tar > SHA256SUMS
```

Use your approved artifact repository or media process to transfer the two archives, approved checksums and checkpoint directory. On the isolated Spark, with the prerequisites installed:

```sh
sha256sum -c SHA256SUMS
npm install -g --offline --no-audit --no-fund ./q4chat-0.4.0-rc.2.tgz
docker load -i spark-vllm-arm64.tar
export Q4CHAT_OFFLINE=1
q4chat local setup --model-dir "$PWD/qwen4-fp8"
q4chat local serve --port 8088
```

On Spark, `Q4CHAT_OFFLINE=1` requires local model files and a local image and fails before attempting a download. q4chat verifies the imported ARM64 image identity and the checkpoint file hashes. Keep the verified model directory available for future runs. After initial setup, chat and serve always require a local image.

From a second terminal, run the acceptance check against the running service:

```sh
node "$(npm root -g)/q4chat/scripts/check-spark.mjs" --port 8088 > spark-check.json
```

The check uses fixed synthetic prompts and verifies key loading, rejection of anonymous requests, model discovery, text, streaming and a parsed tool call. It prints only the CLI version, profile and pass/fail fields and exits nonzero on a failed check. For lifecycle acceptance, open `q4chat local chat`, exchange two turns, type `/exit` and run the check again. Stop `serve` with Ctrl-C and check `docker ps` and `nvidia-smi` locally. Repeat `serve` and the checks with external access disabled. Detailed daemon and vLLM startup logs stay on the device. An authorized operator can review the small report before sharing it through an approved channel.

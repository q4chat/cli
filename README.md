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

`q4chat local benchmark` starts or connects to the installed local runtime and runs a built-in prompt three times with an output cap of 128 tokens. Use `q4chat benchmark` to measure a configured OpenAI-compatible endpoint. The JSON output includes first visible token latency, total latency, reported token usage and estimated generation throughput. Adjust the workload with `--runs` and `--max-tokens`.

After `q4chat login`, run `q4chat local benchmark --submit` to submit the standard workload for review. A compatible loopback endpoint can also use `q4chat benchmark --submit`. The payload contains the model, runtime, CPU name, memory size, token usage, and timing. Prompt and response text, local URLs, and local API keys stay on your computer.

Use `q4chat compare MODEL_A MODEL_B --runs 3 --prompt "Explain mixture of experts."` for a side-by-side run against one endpoint.

[Setup instructions](https://qwen4.chat/install.md) · [Developer API](https://qwen4.chat/api)

## Run Qwen4 on your Mac

The local commands are available in q4chat 0.3.0 and later.

```sh
npm install -g q4chat
q4chat local pull qwen4-35b-a3b-mlx-4bit
q4chat local setup --model qwen4-35b-a3b-mlx-4bit
q4chat local web
```

Use native ARM64 Node.js 22.18 or newer on macOS 15 or newer. The release uses 32.18 GB of MLX 4-bit files from a pinned Hugging Face commit. The runnable profile requires 48 GB of unified memory and uses a 4,096-token context. See the [Local Setup guide](https://qwen4.chat/local#q4chat) for the tested hardware.

`setup --model-dir /path/to/checkpoint` verifies and reuses an existing directory. q4chat also checks the Hugging Face cache and reuses verified files in its own store. Rerun an interrupted command to resume it. `setup --dflash` enables the separately verified RadixArk DFlash2 draft, which adds about 790 MB. Run setup without that flag to return to the baseline.

### Download mirrors

```sh
q4chat local mirrors qwen4-35b-a3b-mlx-4bit --dflash
q4chat local setup --model qwen4-35b-a3b-mlx-4bit --source modelscope --dflash
```

Downloads default to `--source auto`. The probe samples the released weights from your connection and ranks compatible endpoints. Use `--source hf`, `--source modelscope`, or `--source hf-mirror` to choose directly. Every file is checked against its pinned SHA-256. ModelScope is available for the pinned Mac MLX target and DFlash2 draft. The pinned DGX Spark FP8 checkpoint can use Hugging Face or HF Mirror.

### Local Web Chat and API

```sh
q4chat local web --port 9190
```

The command starts inference and opens a full-width browser chat with a collapsible conversation list, local history deletion, Markdown, and per-turn token speed when usage data is available. Use Off, Low, High, or XHigh to set the Qwen4 Thinking level. The bundled API starts at 9190 and moves to the next free port. Use the Base URL printed by the CLI. Use the private local URL printed by q4chat if there is no desktop browser. Open **API settings** to copy the Base URL, model ID and Bearer key for another OpenAI-compatible client. The API binds to loopback. Use an authenticated SSH tunnel for a client on another machine. Ctrl-C stops the browser service and local inference.

DGX Spark supports PNG, JPEG, and WebP attachments with the bundled Qwen4 vLLM profile. For image input on a Mac, use a supported vision checkpoint in an OpenAI-compatible local server and connect to it:

```sh
q4chat local web --base-url http://127.0.0.1:1234/v1 --model MODEL_ID --vision
```

The bundled NanoAttention adapter serves text. Use `q4chat local chat` for the terminal or start only the API with:

```sh
q4chat local serve --port 9190
```

The default endpoint is `http://127.0.0.1:9190/v1`. Use the printed port if 9190 was occupied. Run `q4chat local key` to read the machine's local Bearer key. Use `qwen4-35b-a3b` as the HTTP model ID. Text replies and streaming are supported. For example, in a second terminal:

```sh
curl --fail-with-body http://127.0.0.1:9190/v1/models \
  -H "Authorization: Bearer $(q4chat local key)"
```

The first `serve` installs the pinned adapter and Python environment. Subsequent runs use local files. Ctrl-C stops the server and the model process. Model files, the API key, and replies are handled on your machine.

### Upstream software

- [nanoattention release and licenses](https://github.com/justrach/nanoattention/releases/tag/v0.3.76) and [Qwen4 adapter source](https://github.com/justrach/nanoattention/tree/beca3c5560541bbbb98a94ff1c026d2e538391ff/tools)
- [aria2 1.37.0 and its license](https://github.com/aria2/aria2/tree/release-1.37.0) and [corresponding source and build instructions for the q4chat binary](https://qwen4.chat/downloads/aria2c-1.37.0-source.tar.gz)
- [Python Build Standalone](https://github.com/astral-sh/python-build-standalone/releases/tag/20261208) and [MLX weights at the pinned revision](https://huggingface.co/mlx-community/Qwen4-35B-A3B-4bit/tree/8f55c0174eea7d6ee46ccaefdc1b59b219800209)

## Run Qwen4 on NVIDIA DGX Spark

Use a 128 GB DGX Spark with native Linux ARM64 Node.js 22.18 or newer, curl, and Docker with NVIDIA GPU access. Store the 60.2 GB checkpoint on the local NVMe drive and allow additional space for the Docker image. From the repository directory, run the following commands to install q4chat and start chatting.

```sh
npm install -g .
q4chat local pull qwen4-35b-a3b-fp8
q4chat local setup --model qwen4-35b-a3b-fp8
q4chat local chat
```

Rerun the pull command to resume an interrupted download. If you already have the checkpoint, use `q4chat local setup --model-dir /path/to/checkpoint` in place of the pull and setup commands. After upgrading from the earlier Spark runtime, rerun `q4chat local setup --model qwen4-35b-a3b-fp8` to reuse the registered checkpoint. Type `/exit` to leave chat.

To use the [MiaAI TensorFold recipe](https://github.com/MiaAI-Lab/Qwen4-35B-FP8-DGX-Spark), stop any running local session and run:

```sh
q4chat local setup --recipe tensorfold
q4chat local chat
```

The first setup builds the ARM64 Docker image and downloads a 790 MB DFlash2 draft. It reuses your existing FP8 checkpoint. `local chat`, `local serve`, `local web`, and `local benchmark` use the selected recipe. Run `q4chat local setup --recipe vllm` to switch back.

### Serve the local API

```sh
q4chat local serve --port 9190
```

In your OpenAI-compatible client, use `http://127.0.0.1:9190/v1` as the base URL, `qwen4-35b-a3b` as the model ID, and the output of `q4chat local key` as the API key. To list models from a second terminal, run the following command.

```sh
curl --fail-with-body http://127.0.0.1:9190/v1/models \
  -H "Authorization: Bearer $(q4chat local key)"
```

Press Ctrl-C in the server terminal to stop the service.

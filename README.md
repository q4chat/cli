# q4chat

An independent terminal client for OpenAI-compatible model endpoints. Use Node.js 22.18 or newer.

```sh
npm install -g https://qwen4.chat/downloads/q4chat-0.2.0.tgz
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

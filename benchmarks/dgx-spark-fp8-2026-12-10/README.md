# Qwen4-35B-A3B-FP8 在单台 DGX Spark 上的实测

测试日期为 2026-12-10（北京时间）。q4chat 0.4.0-rc.2 通过 `q4chat local serve --port 8088` 启动 vLLM。两个基准客户端都在同一台 Spark 上通过回环地址发送带鉴权的流式请求。延迟包含本机 HTTP 往返，不包含公网网关。

复跑 GPUwerk 的相同提示和测量脚本，48 个请求全部成功。单并发逐请求解码为 **44.70 tok/s**，比社区记录高 **12.2%**。四并发总吞吐为 **112.00 tok/s**，高 **31.5%**。两套服务在前端、驱动和调度参数上有差别，数据反映两台机器各自配置下的表现。[GPUwerk 社区原始记录](https://gpuwerk.com/assets/benchmarks/gb10-2026-12-06/qwen4-vllm-fp8-mtp3-nothink.txt)

## 硬件和推理配置

| 项目 | 本次运行 |
| --- | --- |
| 机器 | 1 × NVIDIA DGX Spark，GB10，128 GB 统一内存 |
| 软件 | Ubuntu 24.04.4 LTS，NVIDIA 驱动 580.178.04，Docker 29.2.1，Node.js 22.18.0 |
| 模型 | `Qwen/Qwen4-35B-A3B-FP8@4d35041fcd017a5608bd83bb65388757919d029c` |
| vLLM | `0.1.dev26393+gf247de72b`，ARM64 镜像清单 `sha256:d835af2c76ac370346ada7d8e8e61152fbf0a401b03f7732be3039fb49951d67` |
| 服务配置 | FP8 KV cache，3-token MTP，`max-num-seqs=4`，`max-num-batched-tokens=4096`，`gpu-memory-utilization=0.8` |
| 上下文 | `max-model-len=auto`，引擎报告 1,048,576 token。本次运行覆盖的输入长度见下文 |

在禁止测试进程及其推理容器对外联网的条件下，`local pull` 完成 52/52 个模型文件校验，`local setup` 返回首条鉴权回复。独立聊天、复用现有服务的聊天均通过两轮上下文检查。前台服务经 Ctrl-C 退出并再次启动后，密钥读取、匿名请求拒绝、模型发现、普通文本、流式文本、结构化工具调用六项均通过。[重启后的验收记录](hardware-check.json) · [NVIDIA 配方](https://github.com/NVIDIA/local-ai-inference-recipes/blob/acef2a320c22eb3e1b530e5315253c0dc8932d25/models/qwen/qwen4-35b-a3b/dgx-spark/linux/vllm/fp8/recipe.yaml)

## GPUwerk 社区同题复测

采用 GPUwerk 于 2026-12-06 公开的 12 道提示，覆盖代码、散文、JSON 和推理。两边均先预热 2 个请求，按单并发、四并发顺序各测 2 轮，每轮 12 个请求。保留原提示中的逐请求标签、顺序和计时逻辑。温度为 0，关闭思考模式，每次最多输出 512 个 token，允许提前结束。本机共输出 24,364 个 token。[社区报告](https://gpuwerk.com/blog/qwen4-35b-a3b-dgx-spark/) · [测试脚本](https://gpuwerk.com/assets/benchmarks/gb10-2026-12-06/bench.py.txt)

| 指标 | q4chat 两轮 | q4chat 均值 | GPUwerk 两轮 | GPUwerk 均值 | 差异 |
| --- | --- | ---: | --- | ---: | ---: |
| 单并发逐请求解码（tok/s） | 44.2 / 45.2 | 44.70 | 40.2 / 39.5 | 39.85 | +12.2% |
| 单并发总吞吐（tok/s） | 42.6 / 43.7 | 43.15 | 38.6 / 38.1 | 38.35 | +12.5% |
| 单并发首 token 延迟中位数（ms） | 163 / 158 | 160.5 | 197 / 218 | 207.5 | −22.7% |
| 四并发逐请求解码（tok/s） | 30.3 / 29.8 | 30.05 | 23.1 / 22.6 | 22.85 | +31.5% |
| 四并发总吞吐（tok/s） | 112.5 / 111.5 | 112.00 | 85.6 / 84.7 | 85.15 | +31.5% |
| 四并发首 token 延迟中位数（ms） | 289 / 323 | 306.0 | 389 / 374 | 381.5 | −19.8% |

总吞吐用一轮的全部输出 token 除以该轮墙钟时间。逐请求解码用首个至末个文本片段间的耗时计算，然后取本轮请求均值。TTFT 先在每轮 12 个请求内取中位数，再对两轮中位数取均值。差异均相对于社区两轮均值计算。逐条记录与汇总已核对。[逐请求数据](gpuwerk-requests.jsonl) · [双方逐轮汇总](gpuwerk-summary.json)

模型权重修订版、vLLM 构建、GB10 和 MTP3 均一致。GPUwerk 使用 Rust HTTP 前端、32,768 token 上下文、最多 64 个序列、0.75 的 GPU 内存利用率及驱动 580.159.03，并显式设置索引器缓存与 MTP 索引共享参数。q4chat 使用 Python HTTP 前端，其余参数见上表。每种并发只有两轮，因此这次差异无法单独归因于 CLI、某个服务参数或硬件个体。这组测试衡量服务性能，未测答案准确率。[社区启动参数](https://gpuwerk.com/assets/benchmarks/gb10-2026-12-06/qwen4-run.sh.txt)

复测时使用社区原脚本（SHA-256 为 `4a5dd2e7cd0340728092e3ec5fa438eed8c16f46bc4cb6a9e28c2537d3133cbb`），将 HTTP 端口改为 8088，并在请求中传入本地 q4chat Bearer 密钥。测试机保留了适配后的 `benchmark/gpuwerk-local.py`。加载该机的 `env-rc2.sh` 并在另一终端启动服务后，可在测试目录用以下命令写入一个新的结果文件。

```sh
out=$(mktemp)
CONCS="1 4" RUNS=2 python3 benchmark/gpuwerk-local.py \
  qwen4-35b-a3b vllm-qwen4-fp8-mtp3-nothink "$out" \
  '{"chat_template_kwargs":{"enable_thinking":false}}'
```

NVIDIA 在同一权重和 vLLM 版本上另有 **43.08 tok/s** 的单并发解码记录，使用 AIPerf 和 SPEED-Bench 编码负载、输出长度设为 8192，与这里的 12 道混合提示有别。[NVIDIA 原始测量](https://github.com/NVIDIA/local-ai-inference-recipes/blob/acef2a320c22eb3e1b530e5315253c0dc8932d25/models/qwen/qwen4-35b-a3b/dgx-spark/linux/vllm/fp8/performance.yaml)

## llama-benchy 固定长度测试

TTFT 表示从客户端发出请求到收到第一个 token 的时间。表内为工具报告的均值 ± 标准差。预填充和总生成吞吐按每批计算，每种并发有 3 批。逐请求指标在单并发下有 3 条样本，四并发下有 12 条。[llama-benchy 原始 JSON](llama-benchy.json)

| 并发 | 预填充总吞吐（tok/s） | 生成总吞吐（tok/s） | 逐请求生成（tok/s） | 端到端 TTFT（ms） |
| ---: | ---: | ---: | ---: | ---: |
| 1 | 4422.53 ± 70.28 | 35.70 ± 6.11 | 35.70 ± 6.11 | 466.50 ± 7.17 |
| 4 | 4731.03 ± 32.03 | 86.78 ± 5.57 | 26.97 ± 3.48 | 1236.76 ± 420.64 |

使用 llama-benchy 0.4.0、模型随附的 `tokenizer-compat`、NumPy 随机种子 42。输入取自工具默认的《福尔摩斯探案集》，文本 SHA-256 为 `b9c105a5c0cf9fcb37c7d0211658851ed56074519c9455d15e20f04c0c5a3174`。两种并发均先预热一批，再各测三批。客户端为每个请求生成不同输入以减少前缀缓存复用，强制生成 128 个 token，关闭思考模式。[llama-benchy v0.4.0](https://github.com/eugr/llama-benchy/tree/v0.4.0)

复测时，在启动服务的 Spark 上将兼容分词器目录赋给 `TOKENIZER_DIR`。离线客户端可预先将上述文本放到 `~/.cache/llama-benchy/cc6a0b5782734ee3b9069aa3b64cc62c.txt`。安装了 llama-benchy 0.4.0 的 Python 环境可以这样复现参数、随机种子和鉴权。

```sh
python3 - --base-url http://127.0.0.1:8088/v1 \
  --model Qwen/Qwen4-35B-A3B-FP8 --served-model-name qwen4-35b-a3b \
  --tokenizer "$TOKENIZER_DIR" --pp 2048 --tg 128 --exact-tg --depth 0 \
  --concurrency 1 4 --runs 3 --no-cache --extra-body temperature=0 \
  --extra-body 'chat_template_kwargs={"enable_thinking":false}' \
  --no-results-on-fail --format json --save-result llama-benchy.json <<'PY'
import subprocess
import sys
import numpy as np
from llama_benchy.__main__ import main

np.random.seed(42)
key = subprocess.check_output(["q4chat", "local", "key"], text=True).strip()
sys.argv.extend(["--api-key", key])
main()
PY
```

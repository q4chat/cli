// MiaAI's single-GB10 DFlash2 profile, from start.sh at the release's pinned revision.
export function tensorFoldArgs(runtime, socket) {
  const tuning = {
    TENSORFOLD_MEMORY_RESERVE_GIB: 2, TENSORFOLD_PREFILL_SHARE: 0.68,
    TF_FLASHNEXT_KV_PAGES: 256, TF_FLASHNEXT_KV_PAGES_ALL: 0,
    TF_FLASHNEXT_CONFIDENCE: -0.35, TF_FLASHNEXT_DRAFTS: 6, TF_FLASHNEXT_DRAFTS_GREEDY: 8,
    TF_FLASHNEXT_GRAPH_TAIL: 1, TF_FLASHNEXT_DECODE_GRAPH: 0, TF_FLASHNEXT_WINDOW_GRAPH_PARITY: 1,
    TF_FLASHNEXT_GATHER_EARLY: 1, TF_FLASHNEXT_PREFILL_MTP_LEAN: 1, TF_FLASHNEXT_GDN_CHAIN_TPR: 0,
    TF_FLASHNEXT_WARM_AHEAD: 1, TF_FLASHNEXT_FUSED_SPLIT: 1, TF_FLASHNEXT_ATTN_LANES: 1,
    TF_FLASHNEXT_DENSE_FP8: 1, TF_FLASHNEXT_HC_FP8: 1, TF_FLASHNEXT_HEAD_FP8: 1,
    TF_FLASHNEXT_POOLED_FP8: 1, TF_FLASHNEXT_MOE_DECODE_FP8: 1, TF_QMMF_HALF_BN: 1,
    TF_FLASHNEXT_CHUNK: 4352, TF_FLASHNEXT_TAP: 6,
  };
  return {
    environment: Object.entries(tuning).flatMap(([name, value]) => ['--env', name + '=' + value]),
    command: ['serve', '/model', '--unix-socket', socket, '--name', runtime.apiModel, '--backend', 'cuda',
      '--context', String(runtime.context), '--kv-cache', 'fp8', '--parallel', '16', '--prompt-cache-gib', '16',
      '--max-tokens', '8192', '--temperature', '0.6', '--top-p', '0.95', '--top-k', '20',
      '--thinking', '--vision', '--vision-max-images', '50', '--drafter', '/dflash2'],
  };
}

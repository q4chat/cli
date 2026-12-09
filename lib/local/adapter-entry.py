"""Launch the pinned nanoattention Qwen4 adapter with the q4chat queue policy."""
import sys
from pathlib import Path

adapter_path = Path(sys.argv.pop(1)).resolve()
sys.path.insert(0, str(adapter_path.parent))
import qwen4_adapter as adapter


class LocalBackend(adapter.Qwen4Backend):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, max_queue=4, **kwargs)


adapter.Qwen4Backend = LocalBackend
adapter.main()

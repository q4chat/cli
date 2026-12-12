"""Launch the pinned nanoattention Qwen4 adapter with the q4chat queue policy."""
import errno
import sys
from pathlib import Path

adapter_path = Path(sys.argv.pop(1)).resolve()
sys.path.insert(0, str(adapter_path.parent))
import qwen4_adapter as adapter


class LocalBackend(adapter.Qwen4Backend):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, max_queue=4, **kwargs)


class LocalServer(adapter.Qwen4AdapterServer):
    def __init__(self, address, *args, **kwargs):
        host, first_port = address
        last_port = min(first_port + 99, 65535) if first_port else 0
        for port in range(first_port, last_port + 1):
            try:
                super().__init__((host, port), *args, **kwargs)
                return
            except OSError as error:
                if error.errno != errno.EADDRINUSE or not first_port:
                    raise
        raise OSError(errno.EADDRINUSE, f'No free API port between {first_port} and {last_port}')


adapter.Qwen4Backend = LocalBackend
adapter.Qwen4AdapterServer = LocalServer
adapter.main()

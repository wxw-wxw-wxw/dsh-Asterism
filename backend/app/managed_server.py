"""Run the local FastAPI service for the lifetime of a DSH Host pipe."""

import os
import socket
import sys
from threading import Thread

import uvicorn


class ManagedServer(uvicorn.Server):
    async def startup(self, sockets=None):
        await super().startup(sockets)
        if self.started and not self.should_exit:
            # Native libraries may inspect stdio during import. Start the Windows pipe read after app startup.
            Thread(target=self.watch_host, name="memoryhub-host-pipe", daemon=True).start()
            print(f"MEMORYHUB_READY {sockets[0].getsockname()[1]}", flush=True)

    def watch_host(self):
        try:
            # The Host sends no input. Closing its pipe also covers abrupt Host termination.
            os.read(sys.stdin.fileno(), 1)
        finally:
            self.should_exit = True


def main() -> int:
    with socket.socket() as listener:
        listener.bind(("127.0.0.1", 0))
        server = ManagedServer(uvicorn.Config("app.main:app", lifespan="on", access_log=False,
                                             timeout_graceful_shutdown=3))

        server.run(sockets=[listener])
        return 0 if server.started else 1


if __name__ == "__main__":
    raise SystemExit(main())

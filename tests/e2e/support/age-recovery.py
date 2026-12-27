"""Drive the reference age client's normal terminal password prompt."""
import errno
import os
import pty
import select
import signal
import sys
import time

secret = sys.stdin.buffer.readline(1024)
pid, terminal = pty.fork()
if pid == 0:
    os.execv(sys.argv[1], sys.argv[1:])

deadline = time.monotonic() + 30
prompt = b""
diagnostic = b""
sent = False
status = 1
try:
    while time.monotonic() < deadline:
        ready, _, _ = select.select([terminal], [], [], max(0, deadline - time.monotonic()))
        if not ready:
            break
        try:
            chunk = os.read(terminal, 4096)
        except OSError as error:
            if error.errno != errno.EIO:
                raise
            break
        if not chunk:
            break
        if sent:
            diagnostic = (diagnostic + chunk)[-4096:]
        else:
            prompt = (prompt + chunk.lower())[-4096:]
            if b"passphrase" in prompt and b":" in prompt.split(b"passphrase", 1)[1]:
                os.write(terminal, secret)
                sent = True
    else:
        os.kill(pid, signal.SIGKILL)
finally:
    os.close(terminal)
    child, status = os.waitpid(pid, os.WNOHANG)
    if child == 0:
        if time.monotonic() >= deadline:
            os.kill(pid, signal.SIGKILL)
        _, status = os.waitpid(pid, 0)

exit_code = os.waitstatus_to_exitcode(status)
if sent and exit_code == 1 and b"age: error: no identity matched any of the recipients" in diagnostic:
    raise SystemExit("Reference age found no matching identity")
if not sent or exit_code != 0:
    raise SystemExit("Reference age recovery did not complete successfully")

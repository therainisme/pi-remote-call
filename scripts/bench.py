"""Local helper benchmark: wall time, Python allocations, JSON wire bytes; no SSH required."""
import importlib.util
import json
import os
from pathlib import Path
import statistics
import sys
import tempfile
import time
import tracemalloc

sys.dont_write_bytecode = True
spec = importlib.util.spec_from_file_location("helper", Path(__file__).resolve().parents[1] / "src/remote_helper.py")
helper = importlib.util.module_from_spec(spec)
spec.loader.exec_module(helper)


def measure(case, request):
    samples = []
    for _ in range(3):
        start = time.perf_counter()
        result = helper.handle(request)
        samples.append((time.perf_counter() - start) * 1000)
    tracemalloc.start()
    helper.handle(request)
    peak = tracemalloc.get_traced_memory()[1]
    tracemalloc.stop()
    print(json.dumps(dict(case=case, median_ms=round(statistics.median(samples), 2), peak_bytes=peak,
                          request_bytes=len(json.dumps(request)), result_bytes=len(json.dumps(result)))))


with tempfile.TemporaryDirectory() as directory:
    path = os.path.join(directory, "fixture.log")
    with open(path, "wb") as f:
        f.write((b"x" * 127 + b"\n") * 65536)
    for case, args in [("full", dict(limit=100)), ("fast", dict(limit=100, fast=True)),
                       ("tail", dict(tail=100)), ("anchors", dict(limit=100, anchors=True)),
                       ("batch", dict(batch=[path] * 4, limit=100))]:
        measure(case, dict(operation="read", path=path, **args))
    with open(path, "wb") as f:
        f.write(b"x" * 8388608)
    measure("single-line", dict(operation="read", path=path))

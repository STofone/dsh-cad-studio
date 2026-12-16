# Resident kernel worker: reads one JSON job per line from stdin, execs it in a
# fresh globals dict, and reports exceptions on a marker line. The markers are
# passed as argv[1]/argv[2] by index.js (BEGIN/END constants).
import sys, json, traceback, os

_BEGIN = sys.argv[1] if len(sys.argv) > 1 else "###CAD_STUDIO_RESULT###"
_END = sys.argv[2] if len(sys.argv) > 2 else "###CAD_STUDIO_END###"

for line in sys.stdin:
    try:
        job = json.loads(line)
    except Exception:
        continue
    g = {"__name__": "__cad_job__", "os": os}
    try:
        exec(compile(job.get("code", ""), "<cad-job>", "exec"), g)
    except BaseException:
        # Same payload shape a raising script prints, so the caller sees one
        # failure path whether the kernel is cold or resident. The emit is
        # itself guarded: a non-UTF8 stdout made json.dumps(arr) raise here,
        # which killed the worker and looked like a kernel crash to callers.
        try:
            _payload = _BEGIN + json.dumps({"ok": False, "traceback": traceback.format_exc()}) + _END + "\n"
        except BaseException:
            _payload = _BEGIN + "{\"ok\": false, \"error\": \"worker could not encode the traceback\"}" + _END + "\n"
        sys.stdout.write(_payload)
    try:
        sys.stdout.flush()
    except BaseException:
        pass

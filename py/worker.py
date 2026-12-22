# Resident kernel worker: reads one JSON job per line from stdin, execs it in a
# fresh globals dict, and reports exceptions on a marker line. index.js passes
# the markers in the environment: FreeCADCmd puts its own path in sys.argv
# (Windows: argv[0]=freecadcmd.exe, then the script; Linux 0.20: argv=[script]
# only, extra args dropped), so argv positions are not portable.
import sys, json, traceback, os

# Move C-level fd1 (FreeCAD's banner and OCC/STEP "Statistics on Transfer") to
# stderr before the first job imports FreeCAD, so job `stdout` carries only the
# script's own print() (issue #64 item 5). Python's sys.stdout keeps the
# original fd1 so the marker line still reaches the host.
if os.name != "nt" or hasattr(os, "dup"):
    try:
        _c_stdout_fd = os.dup(1)
        os.dup2(2, 1)
        sys.stdout = os.fdopen(_c_stdout_fd, "w", encoding="utf-8", buffering=1)
    except BaseException:
        pass

_BEGIN = os.environ.get("CAD_STUDIO_BEGIN", "###CAD_STUDIO_RESULT###")
_END = os.environ.get("CAD_STUDIO_END", "###CAD_STUDIO_END###")

# Read raw bytes and decode UTF-8 ourselves: on Windows (freecadcmd 1.1) the
# embedded Python leaves sys.stdin on the console code page even with
# PYTHONIOENCODING=utf-8, so job code with Chinese comments/strings came back as
# lone surrogates (compile -> UnicodeEncodeError) or an unparseable line that
# was silently dropped (caller waited out its whole timeout).
_stdin = getattr(sys.stdin, "buffer", None) or sys.stdin
for line in _stdin:
    try:
        if isinstance(line, (bytes, bytearray)):
            line = line.decode("utf-8")
        job = json.loads(line)
    except Exception as exc:
        # Never drop a job silently: answer with a visible failure.
        try:
            _bad = _BEGIN + json.dumps({"ok": False, "error": "worker could not read the job line: %s: %s" % (type(exc).__name__, exc)}) + _END + "\n"
            sys.stdout.write(_bad)
            sys.stdout.flush()
        except BaseException:
            pass
        continue
    g = {"__name__": "__cad_job__", "os": os}
    try:
        _cwd0 = os.getcwd()
    except BaseException:
        _cwd0 = None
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
    finally:
        # A script job chdirs into its own directory (#73); restore the cwd so
        # the next inline job in this resident kernel sees the original one.
        if _cwd0 is not None:
            try:
                os.chdir(_cwd0)
            except BaseException:
                pass
    try:
        sys.stdout.flush()
    except BaseException:
        pass

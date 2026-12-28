"""datebomb clock for Python. Found through PYTHONPATH.

Adds a fixed offset to time.time(), datetime.now(), date.today() and friends.
time.monotonic(), time.perf_counter() and file times are left alone. The
methods are swapped inside the real datetime types, so isinstance(), pickle and
C extensions still see the one true datetime class.
"""
import os
import sys


def _datebomb():
    import time

    beacon = os.environ.get("DATEBOMB_BEACON")
    try:
        offset_ms = int(os.environ.get("DATEBOMB_OFFSET_MS", ""))
    except ValueError:
        return
    if not beacon:
        return

    problem = None
    if offset_ms:
        try:
            _install(time, offset_ms)
        except Exception as error:  # an interpreter that isn't CPython, maybe
            problem = repr(error)

    argv = getattr(sys, "orig_argv", None) or []
    launchers = ("tox", "nox", "poetry", "pipenv", "hatch", "pdm", "pip", "pip3")
    words = [os.path.basename(a).lower().replace(".exe", "") for a in argv[1:4]]
    first = next((w for w in words if not w.startswith("-")), "")
    if problem is None:
        try:
            import json

            path = os.path.join(beacon, "python-%d.json" % os.getpid())
            with open(path, "w") as handle:
                json.dump(
                    {
                        "runtime": "python",
                        "version": sys.version.split()[0],
                        "pid": os.getpid(),
                        "launcher": first in launchers,
                        "main": " ".join(argv[1:4]).replace("\\", "/"),
                        "now": int(time.time() * 1000),
                    },
                    handle,
                )
        except OSError:
            pass


def _install(time, offset_ms):
    import ctypes
    import datetime as dt
    import gc

    seconds = offset_ms / 1000
    nanos = offset_ms * 1000000
    real = {n: getattr(time, n) for n in ("time", "time_ns", "localtime", "gmtime", "ctime", "strftime", "asctime")}
    fake = {
        "time": lambda: real["time"]() + seconds,
        "time_ns": lambda: real["time_ns"]() + nanos,
        "localtime": lambda secs=None: real["localtime"](fake["time"]() if secs is None else secs),
        "gmtime": lambda secs=None: real["gmtime"](fake["time"]() if secs is None else secs),
        "ctime": lambda secs=None: real["ctime"](fake["time"]() if secs is None else secs),
        "asctime": lambda t=None: real["asctime"](fake["localtime"]() if t is None else t),
        "strftime": lambda f, t=None: real["strftime"](f, fake["localtime"]() if t is None else t),
    }
    for name, function in fake.items():
        function.__name__ = function.__qualname__ = name

    utc = dt.timezone.utc
    from_timestamp = dt.datetime.fromtimestamp

    def now(cls, tz=None):
        return cls.fromtimestamp(fake["time"](), tz)

    def utcnow(cls):
        value = from_timestamp(fake["time"](), utc)
        return cls(value.year, value.month, value.day, value.hour, value.minute, value.second, value.microsecond)

    def today(cls):
        return cls.fromtimestamp(fake["time"]())

    swaps = [
        (dt.datetime, {"now": classmethod(now), "utcnow": classmethod(utcnow), "today": classmethod(today)}),
        (dt.date, {"today": classmethod(today)}),
    ]
    saved = []
    for cls, methods in swaps:
        namespace = gc.get_referents(cls.__dict__)[0]
        saved.append((cls, namespace, methods, {k: namespace.get(k) for k in methods}))

    def switch(on):
        for name in fake:
            setattr(time, name, fake[name] if on else real[name])
        for cls, namespace, methods, originals in saved:
            for key in methods:
                value = methods[key] if on else originals[key]
                if value is None:
                    namespace.pop(key, None)
                else:
                    namespace[key] = value
            ctypes.pythonapi.PyType_Modified(ctypes.py_object(cls))

    switch(True)
    _step_aside_for_time_machine(switch)


def _step_aside_for_time_machine(switch):
    """time-machine rewrites the C functions behind datetime.now(), so those
    have to be back in place when it loads and while it travels."""
    import importlib.util

    depth = [0]

    def around(before, after):
        def wrapped_before(*args, **kwargs):
            if depth[0] == 0:
                switch(False)
            depth[0] += 1
            return before(*args, **kwargs)

        def wrapped_after(*args, **kwargs):
            try:
                return after(*args, **kwargs)
            finally:
                depth[0] = max(0, depth[0] - 1)
                if depth[0] == 0:
                    switch(True)

        return wrapped_before, wrapped_after

    class Finder:
        def __init__(self, name, adapt):
            self.name = name
            self.adapt = adapt

        def find_spec(self, name, path=None, target=None):
            if name != self.name:
                return None
            sys.meta_path.remove(self)
            spec = importlib.util.find_spec(name)
            if spec is None or spec.loader is None:
                return spec
            execute = spec.loader.exec_module

            def exec_module(module):
                switch(False)
                try:
                    execute(module)
                finally:
                    switch(True)
                self.adapt(module)

            spec.loader.exec_module = exec_module
            return spec

    def adapt_core(module):  # time-machine 3
        if hasattr(module, "unpatch"):
            module.patch, module.unpatch = around(module.patch, module.unpatch)

    def adapt_package(module):  # time-machine 2 has no unpatch()
        if not hasattr(sys.modules.get("_time_machine"), "unpatch"):
            travel = module.travel
            travel.start, travel.stop = around(travel.start, travel.stop)

    sys.meta_path[:0] = [Finder("_time_machine", adapt_core), Finder("time_machine", adapt_package)]


def _chain():
    """Run the sitecustomize this file hides, if there is one."""
    here = os.path.dirname(os.path.abspath(__file__))
    for entry in sys.path:
        if not entry or os.path.abspath(entry) == here:
            continue
        other = os.path.join(entry, "sitecustomize.py")
        if os.path.isfile(other):
            with open(other, "rb") as handle:
                exec(compile(handle.read(), other, "exec"), {"__name__": "sitecustomize", "__file__": other})
            return


_datebomb()
_chain()

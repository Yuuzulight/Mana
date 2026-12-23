"""Optional process-tree sampling. Never initialize NVML for CPU or fixtures."""
import threading


class Monitor:
    def __init__(self):
        self.data = {f"{phase}_{kind}_mib": None for phase in ("baseline", "peak")
                     for kind in ("ram", "vram")}
        self.stop = threading.Event()
        self.thread = None
        self.nv = None

    def start(self, gpu):
        import psutil
        self.ps = psutil
        self.root = psutil.Process()
        self.data.update(psutil=psutil.__version__, host_ram_mib=psutil.virtual_memory().total/2**20)
        if gpu:
            import pynvml
            pynvml.nvmlInit()
            self.nv = pynvml
            self.handle = pynvml.nvmlDeviceGetHandleByIndex(0)
            self.data.update(gpu_total_mib=pynvml.nvmlDeviceGetMemoryInfo(self.handle).total/2**20,
                             gpu=pynvml.nvmlDeviceGetName(self.handle),
                             driver=pynvml.nvmlSystemGetDriverVersion())
        self.sample("baseline")
        self.thread = threading.Thread(target=self.watch, daemon=True)
        self.thread.start()

    def sample(self, phase):
        pids = set()
        rss = 0
        for proc in [self.root, *self.root.children(recursive=True)]:
            try:
                rss += proc.memory_info().rss
                pids.add(proc.pid)
            except self.ps.NoSuchProcess:
                pass
        self.record(phase, "ram", rss)
        if self.nv:
            try:
                sizes = [p.usedGpuMemory for p in
                         self.nv.nvmlDeviceGetComputeRunningProcesses(self.handle) if p.pid in pids]
                if any(s is None or s >= 2**63 for s in sizes):
                    raise ValueError
                if sizes or phase == "baseline":
                    self.record(phase, "vram", sum(sizes))
            except (ValueError, self.nv.NVMLError):
                self.data["vram_unavailable"] = True

    def record(self, phase, kind, size):
        key = f"{phase}_{kind}_mib"
        self.data[key] = max(self.data[key] or 0, size/2**20)

    def watch(self):
        try:
            while not self.stop.is_set():
                self.sample("peak")
                self.stop.wait(.1)
        except Exception:
            self.data["sampling_error"] = True

    def close(self):
        self.stop.set()
        if self.thread:
            self.thread.join()
        if self.nv:
            self.nv.nvmlShutdown()
        if self.data.get("vram_unavailable"):
            self.data["peak_vram_mib"] = None

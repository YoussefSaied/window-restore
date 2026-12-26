from collections import defaultdict, deque
import os
from time import monotonic


AVERAGE_SECONDS = 30
CLOCK_TICKS = os.sysconf('SC_CLK_TCK')


def process_table():
    processes = {}
    with os.scandir('/proc') as entries:
        for entry in entries:
            if not entry.name.isdecimal():
                continue
            try:
                with open(f'{entry.path}/stat', 'rb') as stat:
                    fields = stat.read().rsplit(b')', 1)[1].split()
                # The suffix starts at field 3. The command can contain spaces or parentheses.
                parent = int(fields[1])
                ticks = int(fields[11]) + int(fields[12])
                started = int(fields[19])
            except (OSError, IndexError, ValueError):
                continue
            processes[int(entry.name)] = (parent, ticks, started)
    return processes


def memory_kib(pid):
    try:
        with open(f'/proc/{pid}/smaps_rollup', 'rb') as mappings:
            for line in mappings:
                if line.startswith(b'Pss:'):
                    return int(line.split()[1])
    except (OSError, ValueError):
        pass
    return None


def system_used_kib():
    # GNOME System Monitor uses total RAM minus the kernel's available estimate.
    fields = {}
    try:
        with open('/proc/meminfo', encoding='ascii') as meminfo:
            for line in meminfo:
                key, _, value = line.partition(':')
                if key in ('MemTotal', 'MemAvailable'):
                    fields[key] = int(value.split()[0])
    except (OSError, ValueError):
        return None
    if 'MemTotal' in fields and 'MemAvailable' in fields:
        return fields['MemTotal'] - fields['MemAvailable']
    return None


def app_processes(roots, processes):
    children = defaultdict(list)
    for pid, (parent, _, _) in processes.items():
        children[parent].append(pid)
    all_roots = set().union(*roots.values())
    for app, app_roots in roots.items():
        pending = list(app_roots & processes.keys())
        members = set()
        while pending:
            pid = pending.pop()
            if pid in members:
                continue
            members.add(pid)
            # A descendant with its own app window accounts for its own subtree.
            pending.extend(child for child in children[pid] if child not in all_roots)
        if members:
            yield app, members


class ResourceSampler:
    def __init__(self):
        self._previous = {}
        self._history = {}
        self._total_ram = deque()
        self._last = None

    def sample(self, roots):
        processes = process_table() if roots else {}
        now = monotonic()
        cutoff = now - AVERAGE_SECONDS
        elapsed = now - self._last if self._last is not None else 0
        if elapsed >= AVERAGE_SECONDS:
            self._previous.clear()
            self._history.clear()

        previous, history, averages, memory = {}, {}, {}, {}
        for app, pids in app_processes(roots, processes):
            current = {pid: processes[pid][1:] for pid in pids}
            old = self._previous.get(app, {})
            deltas = [ticks - old[pid][0] for pid, (ticks, started) in current.items()
                      if pid in old and started == old[pid][1]]
            cpu = 100 * sum(deltas) / (CLOCK_TICKS * elapsed) if elapsed and deltas else None
            for pid in pids - memory.keys():
                memory[pid] = memory_kib(pid)
            readings = [memory[pid] for pid in pids if memory[pid] is not None]
            ram = sum(readings) if readings else None

            samples = self._history.get(app, deque())
            samples.append((now, elapsed, cpu, ram))
            while samples[0][0] <= cutoff:
                samples.popleft()
            intervals = [(min(duration, end - cutoff), value)
                         for end, duration, value, _ in samples if value is not None]
            ram_samples = [value for _, _, _, value in samples if value is not None]
            averages[app] = (
                sum(duration * value for duration, value in intervals) /
                sum(duration for duration, _ in intervals) if intervals else None,
                sum(ram_samples) / len(ram_samples) if ram_samples else None,
            )
            previous[app] = current
            history[app] = samples

        # The same PID can serve windows from more than one app group.
        measured_ram = [kib for kib in memory.values() if kib is not None]
        if measured_ram:
            self._total_ram.append((now, sum(measured_ram)))
        while self._total_ram and self._total_ram[0][0] <= cutoff:
            self._total_ram.popleft()
        open_apps_ram = (sum(kib for _, kib in self._total_ram) / len(self._total_ram)
                         if measured_ram else None)

        self._previous, self._history, self._last = previous, history, now
        return averages, open_apps_ram, system_used_kib()

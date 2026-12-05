"""Passive host-side CPU observer for one PQE performance window series (macOS, no privileges).

Question it answers: when guest CPU per unit of work shifts, did the VM's vCPU threads execute the
same instructions on a slower core tier / with more runnable wait, or did the instruction count rise?

Every interval it appends one JSON line with cumulative per-process counters read through
proc_pid_rusage(RUSAGE_INFO_V6) for same-user processes whose command matches a pattern:
CPU time, instructions, cycles, upper-tier ("P") cycles/time, runnable time, per-QoS CPU time, energy.
Every `--ps-every` intervals it also records cumulative CPU seconds of all host processes from ps(1),
which covers processes owned by other users. It reads counters only; it sends no signals, changes no
priority and opens no project, Docker, database or browser file.
"""
import argparse
import ctypes
import json
import os
import re
import signal
import subprocess
import time

FIELDS = [
    'user_time', 'system_time', 'pkg_idle_wkups', 'interrupt_wkups', 'pageins', 'wired_size',
    'resident_size', 'phys_footprint', 'proc_start_abstime', 'proc_exit_abstime', 'child_user_time',
    'child_system_time', 'child_pkg_idle_wkups', 'child_interrupt_wkups', 'child_pageins',
    'child_elapsed_abstime', 'diskio_bytesread', 'diskio_byteswritten', 'cpu_time_qos_default',
    'cpu_time_qos_maintenance', 'cpu_time_qos_background', 'cpu_time_qos_utility', 'cpu_time_qos_legacy',
    'cpu_time_qos_user_initiated', 'cpu_time_qos_user_interactive', 'billed_system_time',
    'serviced_system_time', 'logical_writes', 'lifetime_max_phys_footprint', 'instructions', 'cycles',
    'billed_energy', 'serviced_energy', 'interval_max_phys_footprint', 'runnable_time', 'flags',
    'user_ptime', 'system_ptime', 'pinstructions', 'pcycles', 'energy_nj', 'penergy_nj',
]
KEEP = [
    'user_time', 'system_time', 'instructions', 'cycles', 'user_ptime', 'system_ptime', 'pinstructions',
    'pcycles', 'runnable_time', 'energy_nj', 'penergy_nj', 'cpu_time_qos_default',
    'cpu_time_qos_maintenance', 'cpu_time_qos_background', 'cpu_time_qos_utility', 'cpu_time_qos_legacy',
    'cpu_time_qos_user_initiated', 'cpu_time_qos_user_interactive', 'interrupt_wkups',
]


class Timebase(ctypes.Structure):
    _fields_ = [('numer', ctypes.c_uint32), ('denom', ctypes.c_uint32)]


libproc = ctypes.CDLL('/usr/lib/libproc.dylib')
libc = ctypes.CDLL('/usr/lib/libSystem.B.dylib')


def rusage(pid):
    buffer = (ctypes.c_uint64 * 128)()

    if libproc.proc_pid_rusage(pid, 6, ctypes.byref(buffer)) != 0:
        return None

    values = dict(zip(FIELDS, list(buffer)[2:2 + len(FIELDS)]))

    return {name: values[name] for name in KEEP}


def process_table():
    output = subprocess.run(['/bin/ps', '-A', '-o', 'pid=,uid=,time=,comm='], capture_output=True, text=True).stdout
    rows = []

    for line in output.splitlines():
        parts = line.split(None, 3)

        if len(parts) < 4:
            continue

        clock = parts[2]
        minutes, _, seconds = clock.rpartition(':')
        hours = 0

        if ':' in minutes:
            head, _, minutes = minutes.rpartition(':')
            hours = int(head)

        rows.append((int(parts[0]), int(parts[1]), hours * 3600 + int(minutes or 0) * 60 + float(seconds), parts[3]))

    return rows


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--output', required=True)
    parser.add_argument('--interval', type=float, default=1.0)
    parser.add_argument('--ps-every', type=int, default=5)
    parser.add_argument('--match', action='append', required=True, help='regex on the command path (repeatable)')
    parser.add_argument('--max-seconds', type=float, default=3600.0)
    args = parser.parse_args()
    patterns = [re.compile(pattern) for pattern in args.match]
    timebase = Timebase()
    libc.mach_timebase_info(ctypes.byref(timebase))
    stopping = []
    signal.signal(signal.SIGTERM, lambda *_: stopping.append(True))
    signal.signal(signal.SIGINT, lambda *_: stopping.append(True))
    uid = os.getuid()
    started = time.monotonic()
    tick = 0
    tracked = {}

    with open(args.output, 'x', buffering=1) as out:
        out.write(json.dumps({
            'type': 'observer_start', 'unixMs': time.time_ns() // 1_000_000, 'pid': os.getpid(),
            'intervalSeconds': args.interval, 'psEvery': args.ps_every, 'match': args.match,
            'machTimebase': [timebase.numer, timebase.denom],
            'units': 'user/system/ptime/runnable/qos fields are mach ticks (ns = ticks*numer/denom); cumulative',
        }) + '\n')

        while not stopping and time.monotonic() - started < args.max_seconds:
            deadline = started + (tick + 1) * args.interval
            record = {'type': 'tick', 'unixMs': time.time_ns() // 1_000_000,
                      'monotonicNs': time.monotonic_ns(), 'processes': {}}

            if tick % args.ps_every == 0:
                table = process_table()
                tracked = {pid: command for pid, owner, _, command in table
                           if owner == uid and pid != os.getpid() and any(p.search(command) for p in patterns)}
                record['hostCpuSeconds'] = {f'{pid}:{os.path.basename(command)[:40]}': seconds
                                            for pid, _, seconds, command in table if seconds >= 1.0}

            for pid, command in tracked.items():
                values = rusage(pid)

                if values is not None:
                    record['processes'][str(pid)] = {'command': os.path.basename(command)[:60], **values}

            out.write(json.dumps(record, separators=(',', ':')) + '\n')
            tick += 1
            time.sleep(max(0.0, deadline - time.monotonic()))

        out.write(json.dumps({'type': 'observer_stop', 'unixMs': time.time_ns() // 1_000_000, 'ticks': tick}) + '\n')


if __name__ == '__main__':
    main()

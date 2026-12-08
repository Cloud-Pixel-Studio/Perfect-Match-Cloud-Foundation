"""Collect aggregate resource observations from the disposable CI containers."""

from __future__ import annotations

import json
import math
import re
import subprocess
from threading import Event

from ci_recovery_probe import require

SERVICES = ("api", "web", "postgres", "seaweedfs")
CONTAINERS = {f"pmcloud-{service}-1": service for service in SERVICES}
DATABASE_COUNTS = ("app_connections", "active_connections", "lock_waiters")
DATABASE_SQL = """
SELECT count(*), count(*) FILTER (WHERE state = 'active'),
       count(*) FILTER (WHERE wait_event_type = 'Lock')
FROM pg_stat_activity
WHERE datname = current_database() AND usename = 'pmcloud_app'
  AND backend_type = 'client backend'
"""


def docker(*args: str) -> str:
    return subprocess.run(  # noqa: S603
        ["docker", *args],  # noqa: S607
        check=True,
        capture_output=True,
        timeout=7,
        text=True,
    ).stdout.strip()


def memory_bytes(value: str) -> int:
    usage = value.partition(" / ")[0]
    match = re.fullmatch(r"(\d+(?:\.\d+)?)(B|KiB|MiB|GiB|TiB)", usage)
    require(match is not None, "invalid synthetic Docker memory sample")
    assert match is not None
    return round(float(match[1]) * 1024 ** ("B", "KiB", "MiB", "GiB", "TiB").index(match[2]))


def observe() -> tuple[dict[str, tuple[float, int]], tuple[int, int, int]]:
    output = docker("stats", "--no-stream", "--format", "{{json .}}", *CONTAINERS)
    resources = {}
    for line in output.splitlines():
        row = json.loads(line)
        role = CONTAINERS[row["Name"]]
        percent = row["CPUPerc"]
        require(percent.endswith("%") and role not in resources, "invalid Docker CPU sample")
        cpu = float(percent[:-1])
        require(math.isfinite(cpu) and cpu >= 0, "invalid Docker CPU sample")
        resources[role] = (cpu, memory_bytes(row["MemUsage"]))
    require(set(resources) == set(SERVICES), "incomplete Docker resource sample")

    counts = docker(
        "exec",
        "pmcloud-postgres-1",
        "sh",
        "-ec",
        'PGPASSWORD="$POSTGRES_PASSWORD" exec psql -X -A -t -F , -v ON_ERROR_STOP=1 '
        '-U "$POSTGRES_USER" -d "$POSTGRES_DB" -c "$1"',
        "capacity-observer",
        DATABASE_SQL,
    )
    require(bool(re.fullmatch(r"[0-9]+,[0-9]+,[0-9]+", counts)), "invalid database sample")
    connections, active, locks = map(int, counts.split(","))
    require(max(active, locks) <= connections, "invalid database activity totals")
    return resources, (connections, active, locks)


def sample_resources(stop: Event) -> dict:
    services = {service: {"cpu_peak_percent": 0.0, "memory_peak_bytes": 0} for service in SERVICES}
    database = dict.fromkeys(DATABASE_COUNTS, 0)
    count = 0
    while not stop.is_set():
        resources, connections = observe()
        for service, (cpu, memory) in resources.items():
            values = services[service]
            values["cpu_peak_percent"] = max(values["cpu_peak_percent"], cpu)
            values["memory_peak_bytes"] = max(values["memory_peak_bytes"], memory)
        for key, value in zip(DATABASE_COUNTS, connections, strict=True):
            database[key] = max(database[key], value)
        count += 1
        stop.wait(1)
    return {"samples": count, "services": services, "postgres_peaks": database}

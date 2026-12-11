"""Bounded OSRM travel matrices for the existing routing model."""

import json
import os
from dataclasses import replace
from functools import lru_cache
from math import ceil, isfinite
from time import monotonic
from urllib.error import HTTPError, URLError
from urllib.request import urlopen


class RoadNetworkError(Exception):
    """OSRM could not provide a complete usable road matrix."""


@lru_cache(maxsize=32)
def load_matrix(base, coordinates, cache_window):
    path = ";".join(f"{longitude:.6f},{latitude:.6f}" for longitude, latitude in coordinates)
    try:
        with urlopen(f"{base}/table/v1/driving/{path}?annotations=distance,duration", timeout=5) as response:
            data = json.load(response)
    except (TimeoutError, URLError) as error:
        if (isinstance(error, TimeoutError)
                or isinstance(getattr(error, "reason", None), TimeoutError)
                or isinstance(error, HTTPError) and error.code in (408, 504)):
            raise TimeoutError("The road matrix request timed out.") from error
        raise RoadNetworkError("The road-routing service is unavailable. Try again.") from error
    except (ValueError, OSError) as error:
        raise RoadNetworkError("The road-routing service returned an invalid response.") from error

    if not isinstance(data, dict) or data.get("code") != "Ok":
        raise RoadNetworkError("OSRM could not find a driving connection for these stops.")

    size = len(coordinates)

    def matrix(key, divisor):
        rows = data.get(key)
        if not isinstance(rows, list) or len(rows) != size or any(
            not isinstance(row, list) or len(row) != size or any(
                type(value) not in (int, float) or not isfinite(value) or value < 0
                for value in row
            ) for row in rows
        ):
            raise RoadNetworkError("Some stops have no usable driving connection. Check their locations.")
        return tuple(tuple(ceil(value / divisor) for value in row) for row in rows)

    return matrix("distances", 1), matrix("durations", 60)


def with_road_network(scenario):
    base = os.environ.get("OSRM_BASE_URL", "https://router.project-osrm.org").rstrip("/")
    coordinates = tuple((stop.longitude, stop.latitude) for stop in scenario.stops)
    distance, travel = load_matrix(base, coordinates, int(monotonic() // 300))
    return replace(scenario, distance=distance, travel=travel)


@lru_cache(maxsize=256)
def load_rectangular(base, sources, targets, cache_window):
    """Fetch one directed OSRM matrix block without duplicating shared coordinates."""
    points = tuple(dict.fromkeys((*sources, *targets)))
    lookup = {point: index for index, point in enumerate(points)}
    path = ";".join(f"{lng:.6f},{lat:.6f}" for lng, lat in points)
    start = ";".join(str(lookup[point]) for point in sources)
    end = ";".join(str(lookup[point]) for point in targets)
    try:
        with urlopen(
            f"{base}/table/v1/driving/{path}?sources={start}&destinations={end}&annotations=distance,duration",
            timeout=5,
        ) as response:
            data = json.load(response)
    except (URLError, TimeoutError) as error:
        if (isinstance(error, TimeoutError) or isinstance(getattr(error, "reason", None), TimeoutError)
                or isinstance(error, HTTPError) and error.code in (408, 504)):
            raise TimeoutError("Road matrix request timed out.") from error
        raise RoadNetworkError("The road-network provider could not complete this plan.") from error
    except (OSError, ValueError) as error:
        raise RoadNetworkError("The provider returned an invalid matrix response.") from error
    rows = (data.get("distances"), data.get("durations")) if isinstance(data, dict) else (None, None)
    output = []
    for matrix, divisor in zip(rows, (1, 60)):
        if not isinstance(matrix, list) or len(matrix) != len(sources) or any(
            not isinstance(row, list) or len(row) != len(targets) or any(
                type(value) not in (int, float) or not isfinite(value) or value < 0 for value in row
            ) for row in matrix
        ):
            raise RoadNetworkError("Some locations do not have a usable road connection.")
        output.append(tuple(tuple(ceil(value / divisor) for value in row) for row in matrix))
    return tuple(output)

"""Parse the depot and delivery orders supplied by a dispatcher."""

import csv
import io
import math
import re

from routing import Stop

FIELDS = {"type", "name", "latitude", "longitude", "parcels", "opens", "closes", "service_minutes"}


def minute(value: str) -> int:
    if not re.fullmatch(r"(?:[01][0-9]|2[0-3]):[0-5][0-9]", value):
        raise ValueError("Use 24-hour times in HH:MM format.")
    hour, minutes = map(int, value.split(":"))
    return hour * 60 + minutes


def parse_orders(raw: str) -> tuple[Stop, ...]:
    if len(raw) > 30_000:
        raise ValueError("The CSV is too large.")
    reader = csv.DictReader(io.StringIO(raw.lstrip("\ufeff"), newline=""), strict=True)
    if len(reader.fieldnames or []) != len(FIELDS) or set(reader.fieldnames or []) != FIELDS:
        raise ValueError("Use the columns in the sample CSV.")
    depot = None
    orders = []
    for row in reader:
        try:
            if None in row or any(value is None for value in row.values()):
                raise ValueError("Every row needs eight fields.")
            kind, name = row["type"].strip(), row["name"].strip()
            if not name or len(name) > 100:
                raise ValueError("Names must have 1–100 characters.")
            latitude, longitude = float(row["latitude"]), float(row["longitude"])
            if not (math.isfinite(latitude) and math.isfinite(longitude)
                    and -85 <= latitude <= 85 and -180 <= longitude <= 180):
                raise ValueError("Check the latitude and longitude.")
            opens, closes = minute(row["opens"].strip()), minute(row["closes"].strip())
            if opens >= closes:
                raise ValueError("The window must open before it closes on the same day.")
            parcels, service = int(row["parcels"]), int(row["service_minutes"])
            stop = Stop(name, longitude, latitude, parcels, opens, closes, service)
            if kind == "depot":
                if depot is not None or parcels != 0 or service != 0:
                    raise ValueError("Use one depot with zero parcels and service time.")
                depot = stop
            elif kind == "order":
                if not 1 <= parcels <= 500 or not 0 <= service <= 120:
                    raise ValueError("Orders need 1–500 parcels and 0–120 service minutes.")
                orders.append(stop)
                if len(orders) > 50:
                    raise ValueError("A plan can contain up to 50 orders.")
            else:
                raise ValueError('Type must be "depot" or "order".')
        except ValueError as error:
            raise ValueError(f"CSV line {reader.line_num}: {error}") from error
    if depot is None or not orders:
        raise ValueError("Include one depot and at least one order.")
    return depot, *orders

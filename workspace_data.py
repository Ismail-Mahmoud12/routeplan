"""Validation shared by manual editing, bulk import and dispatch."""

import csv
from datetime import date
from io import StringIO
from math import isfinite
import re

from import_orders import minute


TYPES = {
    "motorcycle": ("Motorcycle", 12, 25, 3),
    "van": ("Car / van", 80, 600, 10),
    "pickup": ("Pickup truck", 150, 1200, 14),
    "truck": ("Heavy truck", 500, 10000, 27),
}
DEFAULT_DEPOT = [30.0454, 31.2395]
EMAIL = re.compile(r"[^\s@]+@[^\s@]+\.[^\s@]+")


def email(value, required=True):
    value = str(value or "").strip().lower()
    if (value or required) and (len(value) > 254 or not EMAIL.fullmatch(value)):
        raise ValueError("Enter a valid email address.")
    return value


def label(value, required=True):
    value = str(value or "").strip()
    if len(value) > 180 or (required and not value):
        raise ValueError("Enter a name of up to 180 characters.")
    return value


def number(value, minimum, maximum, integral=False):
    if isinstance(value, bool):
        raise ValueError("Enter a number.")
    try:
        result = float(value)
    except (TypeError, ValueError) as error:
        raise ValueError("Enter a number.") from error
    if not isfinite(result) or not minimum <= result <= maximum or (integral and not result.is_integer()):
        raise ValueError(f"Enter a {'whole number' if integral else 'number'} between {minimum} and {maximum}.")
    return int(result) if integral else result


def point(value):
    if not isinstance(value, list) or len(value) != 2:
        raise ValueError("Enter latitude and longitude.")
    return [number(value[0], -85, 85), number(value[1], -180, 180)]


def vehicle(value):
    kind = value.get("type")
    if kind not in TYPES:
        raise ValueError("Choose a supported vehicle type.")
    return {
        "type": kind, "name": label(value.get("name")),
        "capacity": number(value.get("capacity"), 1, 1_000_000, True),
        "max_weight_kg": number(value.get("max_weight_kg"), .001, 100_000),
        "fixed_cost": round(number(0 if value.get("fixed_cost", "") == "" else value["fixed_cost"], 0, 1_000_000), 2),
        "consumption": number(value.get("consumption"), .1, 200),
        "driver_name": label(value.get("driver_name"), required=False),
        "driver_email": email(value.get("driver_email"), required=False),
    }


def clock(value):
    return minute(value) if isinstance(value, str) else number(value, 0, 1439, True)


def order(value):
    priority = value.get("priority")
    if priority not in ("normal", "urgent"):
        raise ValueError("Use normal or urgent priority.")
    result = {
        "name": label(value.get("name")), "priority": priority,
        "parcels": number(value.get("parcels"), 1, 1_000_000, True),
        "weight_kg": number(value.get("weight_kg"), .001, 100_000),
    }
    for event in ("pickup", "delivery"):
        result[event] = point(value.get(event))
        result[f"{event}_address"] = label(value.get(f"{event}_address"), required=False)
        opening, closing = (clock(value.get(f"{event}_{edge}")) for edge in ("start", "end"))
        date_keys = [f"{event}_{edge}_date" for edge in ("start", "end")]
        dates = [value.get(key) for key in date_keys]
        if any(dates):
            try:
                days = [date.fromisoformat(day) for day in dates]
            except (TypeError, ValueError) as error:
                raise ValueError(f"Enter valid start and end dates for {event}.") from error
            result.update(zip(date_keys, [day.isoformat() for day in days]))
        else:
            days = [date.min, date.min]
        if (days[0], opening) > (days[1], closing):
            raise ValueError(f"The {event} window ends before it opens.")
        result[f"{event}_start"], result[f"{event}_end"] = opening, closing
    if any(key.endswith("_date") for key in result):
        if "pickup_start_date" not in result or "delivery_end_date" not in result:
            raise ValueError("Enter dates for both pickup and delivery.")
        if (result["pickup_start_date"], result["pickup_start"]) > (
                result["delivery_end_date"], result["delivery_end"]):
            raise ValueError("The delivery window closes before pickup can start.")
    return result


def workspace(value, role):
    if not isinstance(value, dict):
        raise ValueError("Enter valid workspace data.")
    for key in ("fleet", "orders"):
        if not isinstance(value.get(key), list) or any(not isinstance(row, dict) for row in value[key]):
            raise ValueError(f"Enter valid {key}.")
    fleet = [vehicle(row) for row in value["fleet"]]
    if role == "courier" and len(fleet) > 1:
        raise ValueError("Independent mode plans one driver's vehicle.")
    return {
        "fleet": fleet, "orders": [order(row) for row in value["orders"]],
        "depot": point(value.get("depot", DEFAULT_DEPOT)),
        "depot_address": label(value.get("depot_address"), required=False),
        "max_shift_minutes": number(value.get("max_shift_minutes", 0), 0, 10080, True),
        "hourly_cost": round(number(value.get("hourly_cost", 60), 0, 100000), 2),
        "fuel_price": number(value.get("fuel_price", 15), 0, 1000),
    }


def read_orders(raw):
    reader = csv.DictReader(StringIO(raw.lstrip("\ufeff")), strict=True)
    required = {
        "name", "priority", "parcels", "weight_kg",
        *(f"{event}_{field}" for event in ("pickup", "delivery")
          for field in ("latitude", "longitude", "start", "end")),
    }
    fields = reader.fieldnames or []
    if not required.issubset(fields) or len(fields) != len(set(fields)):
        raise ValueError("Use the column headers in the sample Egypt CSV.")
    result = []
    for row in reader:
        try:
            if None in row or any(v is None for v in row.values()):
                raise ValueError("Each row must use the same columns as the header.")
            for event in ("pickup", "delivery"):
                row[event] = [row[f"{event}_latitude"], row[f"{event}_longitude"]]
            result.append(order(row))
        except ValueError as error:
            raise ValueError(f"CSV line {reader.line_num}: {error}") from error
    if not result:
        raise ValueError("Upload at least one order.")
    return result


def validate_drivers(fleet):
    drivers = {}
    for vehicle in fleet:
        address = (vehicle.get("driver_email") or "").strip().lower()
        if not address:
            continue
        if address in drivers:
            raise ValueError(f"Assign different drivers to {drivers[address]} and {vehicle['name']}. "
                             "One vehicle per driver in each dispatch.")
        drivers[address] = vehicle["name"]


def read_fleet(raw):
    reader = csv.DictReader(StringIO(raw.lstrip("\ufeff")), strict=True)
    required = {"type", "name", "capacity", "max_weight_kg", "consumption",
                "driver_name", "driver_email"}
    fields = reader.fieldnames or []
    if not required.issubset(fields) or len(fields) != len(set(fields)):
        raise ValueError("Use the column headers in the sample fleet CSV.")
    fleet = []
    try:
        for row in reader:
            if None in row or any(value is None for value in row.values()):
                raise ValueError("Each row must use the same columns as the header.")
            row["type"] = row["type"].strip().lower()
            entry = vehicle(row)
            if not entry["driver_name"] or not entry["driver_email"]:
                raise ValueError("Enter a driver name and email for every vehicle.")
            fleet.append(entry)
    except (ValueError, csv.Error) as error:
        raise ValueError(f"CSV line {reader.line_num}: {error}") from error
    if not fleet:
        raise ValueError("Upload at least one vehicle.")
    validate_drivers(fleet)
    return fleet

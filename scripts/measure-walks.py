"""Reconstruct walk scenarios from the downloaded OpenStreetMap node and way data."""

import argparse
from collections import Counter, defaultdict
from dataclasses import dataclass
from hashlib import sha256
from heapq import heappop, heappush
from itertools import count
import json
from math import cos, hypot, inf, pi
from pathlib import Path
from xml.etree import ElementTree

ROOT = Path(__file__).resolve().parent.parent
OSM_FILES = ("osm_api_north_extension.osm", "osm_api_central_ecodelta.osm")
OVERPASS_FILE = "osm_north_roads_footways.json"
STOP_XML = "bims_line_stops.xml"
LINE_XML = "bims_line_coords.xml"
STOP_IDS = {
    "BSB518980000": "50000003917",
    "BSB519000000": "50000003915",
    "BSB518300000": "50000003848",
}
STOP_LIMIT = 25
CONSTRUCTION_WAY = "1016039684"
FOOTWAYS = {"footway", "pedestrian", "path", "steps"}
LOCAL_ROADS = {"living_street", "residential", "service", "unclassified", "track"}
MAJOR_ROADS = {"tertiary", "secondary", "primary", "tertiary_link",
               "secondary_link", "primary_link"}
FOOT_ALLOWED = {"yes", "designated", "permissive", "official"}
FOOT_RESTRICTED = {"no", "private", "customers", "destination", "permit", "delivery",
                   "agricultural", "forestry", "discouraged", "use_sidepath"}
PEDESTRIAN_BARRIERS = {"bollard", "cycle_barrier", "entrance", "kerb", "stile",
                       "kissing_gate", "sally_port"}


@dataclass
class Node:
    lon_lat: tuple
    tags: dict


@dataclass
class Way:
    refs: tuple
    tags: dict
    timestamp: str


@dataclass
class Segment:
    way: str
    a: str
    b: str
    forward: bool
    backward: bool


@dataclass
class Snap:
    segment: Segment
    fraction: float
    xy: tuple
    gap: float


def pairwise(sequence):
    return zip(sequence, sequence[1:])


def osm_tags(element):
    return {tag.attrib["k"]: tag.attrib["v"] for tag in element.findall("tag")}


def read_osm(raw):
    nodes, ways = {}, {}
    sources, north_ids, shared = {}, {}, {"nodes": 0, "ways": 0}
    for file in OSM_FILES:
        path = raw / file
        data = path.read_bytes()
        tree = ElementTree.fromstring(data)
        if tree.tag != "osm" or tree.get("version") != "0.6":
            raise ValueError(f"{file}: expected OSM 0.6")
        incoming_nodes = {
            n.attrib["id"]: Node((float(n.attrib["lon"]), float(n.attrib["lat"])), osm_tags(n))
            for n in tree.findall("node")
        }
        incoming_ways = {
            w.attrib["id"]: Way(tuple(nd.attrib["ref"] for nd in w.findall("nd")),
                                osm_tags(w), w.attrib["timestamp"])
            for w in tree.findall("way")
        }
        for new, merged, key in ((incoming_nodes, nodes, "nodes"), (incoming_ways, ways, "ways")):
            shared[key] += len(new.keys() & merged.keys())
            for ident, obj in new.items():
                if ident in merged and merged[ident] != obj:
                    raise ValueError(f"{file}: conflicting OSM {key} ID {ident}")
                merged[ident] = obj
        if file == OSM_FILES[0]:
            north_ids = {"nodes": set(incoming_nodes), "ways": set(incoming_ways)}
        sources[file] = {
            "sha256": sha256(data).hexdigest(),
            "bounds": {key: float(value) for key, value in tree.find("bounds").attrib.items()},
            "nodes": len(incoming_nodes),
            "ways": len(incoming_ways),
            "highwayWays": sum("highway" in w.tags for w in incoming_ways.values()),
            "relations": len(tree.findall("relation")),
            "latestObjectEdit": max(element.attrib["timestamp"]
                                    for element in tree if "timestamp" in element.attrib),
        }
    missing = {ref for w in ways.values() if "highway" in w.tags for ref in w.refs} - nodes.keys()
    if missing:
        raise ValueError(f"Unresolved highway node IDs: {sorted(missing)}")
    return nodes, ways, sources, north_ids, shared


def compare_overpass(raw, nodes, ways, north_ids):
    data = (raw / OVERPASS_FILE).read_bytes()
    source = json.loads(data)
    counts, beyond_north = Counter(), Counter()
    missing, geometries, differing_tags = [], [], []
    for element in source["elements"]:
        kind = element["type"]
        ident = str(element["id"])
        counts[kind] += 1
        if kind == "node":
            xml_obj = nodes.get(ident)
            geometry = (element["lon"], element["lat"])
            xml_geometry = xml_obj.lon_lat if xml_obj else None
        elif kind == "way":
            xml_obj = ways.get(ident)
            geometry = tuple(str(ref) for ref in element["nodes"])
            xml_geometry = xml_obj.refs if xml_obj else None
        else:
            raise ValueError(f"Unexpected Overpass element type {kind}")
        if xml_obj is not None and ident not in north_ids[f"{kind}s"]:
            beyond_north[kind] += 1
        if xml_obj is None:
            missing.append([kind, ident])
        elif geometry != xml_geometry:
            geometries.append([kind, ident])
        if xml_obj and xml_obj.tags != element.get("tags", {}):
            differing_tags.append({
                "type": kind, "id": ident, "xmlTags": xml_obj.tags,
                "overpassTags": element.get("tags", {}),
            })
    overpass_ids = {str(element["id"]) for element in source["elements"] if element["type"] == "way"}
    return {
        "sha256": sha256(data).hexdigest(),
        "snapshotTimeUtc": source["osm3s"]["timestamp_osm_base"],
        "counts": counts, "onlyInCentralXml": beyond_north,
        "missingFromMergedXml": missing, "geometryDifferences": geometries,
        "tagDifferences": differing_tags,
        "northHighwayWaysMissingFromOverpass": sorted(
            ident for ident in north_ids["ways"] - overpass_ids if "highway" in ways[ident].tags
        ),
    }


def restriction(tags):
    if tags.get("foot") in FOOT_RESTRICTED:
        return "foot_restricted"
    if tags.get("foot:conditional") or tags.get("access:conditional"):
        return "conditional_access_unresolved"
    if tags.get("foot") not in FOOT_ALLOWED and tags.get("access") in FOOT_RESTRICTED:
        return "access_restricted"
    return None


def closed_for_construction(tags):
    return (tags.get("highway") in {"construction", "proposed"}
            or tags.get("construction") not in {None, "no"}
            or tags.get("proposed") not in {None, "no"})


def sidewalk_state(tags):
    keys = ("sidewalk", "sidewalk:both", "sidewalk:left", "sidewalk:right")
    values = {tags.get(key) for key in keys}
    if values & {"yes", "both", "left", "right"}:
        return "attached"
    if "separate" in values:
        return "separate"
    return "unmapped"


def way_exclusion(tags, general_roads, hypothetical_open):
    reason = restriction(tags)
    if reason:
        return reason
    if tags.get("area") == "yes":
        return "area_without_path"
    if tags.get("motorroad") == "yes" or tags.get("highway") in {
            "motorway", "motorway_link", "trunk", "trunk_link", "raceway"}:
        return "motor_road"
    if tags.get("barrier") and tags["barrier"] not in PEDESTRIAN_BARRIERS:
        return "way_barrier"
    if closed_for_construction(tags):
        return None if hypothetical_open else "construction_or_proposed"
    highway = tags.get("highway")
    if highway in FOOTWAYS:
        if tags.get("footway") == "crossing" and tags.get("crossing") == "no":
            return "crossing_prohibited"
        return None
    if sidewalk_state(tags) == "separate":
        return "map_separate_sidewalk"
    if highway in LOCAL_ROADS or tags.get("foot") in FOOT_ALLOWED or sidewalk_state(tags) == "attached":
        return None
    if highway in MAJOR_ROADS and general_roads:
        return None
    if highway in MAJOR_ROADS:
        return "major_road_no_footway_evidence"
    return "highway_class_without_foot_access_evidence"


def node_blocked(tags):
    barrier = tags.get("barrier")
    return bool(restriction(tags) or closed_for_construction(tags) or tags.get("locked") == "yes"
                or (barrier and barrier not in PEDESTRIAN_BARRIERS
                    and tags.get("foot") not in FOOT_ALLOWED))


def directions(tags):
    oneway = tags.get("oneway:foot")
    return (oneway not in {"-1", "reverse"} and tags.get("foot:forward") not in FOOT_RESTRICTED,
            oneway not in {"yes", "1", "true"} and tags.get("foot:backward") not in FOOT_RESTRICTED)


def grade_separated(tags):
    return any(tags.get(key) not in {None, "no"} for key in ("bridge", "tunnel")) or tags.get("layer") not in {
        None, "0"
    }


def make_segments(nodes, ways, general_roads=False, open_way=None):
    segments, excluded, blocked_end_segments = [], Counter(), 0
    arterial_nodes = {ref for way in ways.values() if way.tags.get("highway") in MAJOR_ROADS
                      for ref in way.refs}
    for ident, way in ways.items():
        tags = way.tags
        if "highway" not in tags:
            continue
        reason = way_exclusion(tags, general_roads, ident == open_way)
        if reason:
            excluded[reason] += 1
            continue
        forward, backward = directions(tags)
        if not (forward or backward):
            excluded["both_directions_restricted"] += 1
            continue
        for a, b in pairwise(way.refs):
            if a == b:
                continue
            node_tags = (nodes[a].tags, nodes[b].tags)
            prohibited_crossing = any(
                nodes[ref].tags.get("crossing") == "no"
                and (tags.get("footway") == "crossing"
                     or (ref in arterial_nodes and tags.get("highway") not in MAJOR_ROADS))
                for ref in (a, b)
            )
            if any(node_blocked(t) for t in node_tags) or prohibited_crossing:
                blocked_end_segments += 1
                continue
            segments.append(Segment(ident, a, b, forward, backward))
    return segments, {
        "eligibleWays": len({s.way for s in segments}), "eligibleSegments": len(segments),
        "graphNodes": len({n for s in segments for n in (s.a, s.b)}),
        "excludedWaysByReason": excluded, "segmentsAtBlockedNodes": blocked_end_segments,
    }


def meters(a, b):
    return hypot(a[0] - b[0], a[1] - b[1])


def project_to_segment(point, a, b):
    dx, dy = b[0] - a[0], b[1] - a[1]
    f = max(0, min(1, ((point[0] - a[0]) * dx + (point[1] - a[1]) * dy) / (dx**2 + dy**2)))
    xy = a[0] + f * dx, a[1] + f * dy
    return f, xy, meters(point, xy)


def intersects(a, b, c, d):
    """Detect connector contact with a mapped barrier line, including endpoints."""
    def turn(p, q, r):
        return (q[0] - p[0]) * (r[1] - p[1]) - (q[1] - p[1]) * (r[0] - p[0])

    return (max(min(a[0], b[0]), min(c[0], d[0])) <= min(max(a[0], b[0]), max(c[0], d[0]))
            and max(min(a[1], b[1]), min(c[1], d[1])) <= min(max(a[1], b[1]), max(c[1], d[1]))
            and turn(a, b, c) * turn(a, b, d) <= 0
            and turn(c, d, a) * turn(c, d, b) <= 0)


def nearest_snap(point, segments, ways, points, barriers):
    closest = None
    for segment in segments:
        if grade_separated(ways[segment.way].tags) or points[segment.a] == points[segment.b]:
            continue
        fraction, xy, gap = project_to_segment(point, points[segment.a], points[segment.b])
        if closest is not None and gap >= closest.gap:
            continue
        if any(intersects(point, xy, a, b) for a, b in barriers):
            continue
        closest = Snap(segment, fraction, xy, gap)
    return closest


def split_graph(segments, points, snaps):
    graph = defaultdict(list)
    anchor_positions = defaultdict(list)
    anchor_ids = {}
    for ident, snap in snaps.items():
        if snap.fraction == 0 or snap.fraction == 1:
            anchor_ids[ident] = snap.segment.a if snap.fraction == 0 else snap.segment.b
        else:
            anchor_ids[ident] = f"snap:{ident}"
            s = snap.segment
            anchor_positions[s.way, s.a, s.b].append((snap.fraction, anchor_ids[ident]))
    for s in segments:
        segment_m = meters(points[s.a], points[s.b])
        sequence = [(0, s.a), *sorted(anchor_positions[s.way, s.a, s.b]), (1, s.b)]
        for (start, a), (end, b) in pairwise(sequence):
            length = (end - start) * segment_m
            if s.forward:
                graph[a].append((b, length, s.way))
            if s.backward:
                graph[b].append((a, length, s.way))
    return graph, anchor_ids


def shortest_path(graph, start, destination):
    costs, parents = {start: 0}, {}
    queue, tie = [(0, 0, start)], count(1)
    while queue:
        length, _, node = heappop(queue)
        if length > costs[node]:
            continue
        if node == destination:
            edges = []
            while node != start:
                previous, weight, way = parents[node]
                edges.append((previous, node, weight, way))
                node = previous
            return length, list(reversed(edges))
        for next_node, edge_length, way in graph.get(node, ()):
            candidate = length + edge_length
            if candidate < costs.get(next_node, inf):
                costs[next_node] = candidate
                parents[next_node] = node, edge_length, way
                heappush(queue, (candidate, next(tie), next_node))
    return None


def snap_result(snap, ways, lon_lat):
    if snap is None:
        return None
    s = snap.segment
    return {
        "wayId": s.way, "segmentNodeIds": [s.a, s.b], "tags": ways[s.way].tags,
        "wayEditedUtc": ways[s.way].timestamp, "fraction": round(snap.fraction, 9),
        "lonLat": lon_lat(snap.xy), "gapMeters": round(snap.gap, 3),
    }


def distance_result(total):
    return {"distanceMeters": round(total, 3),
            "minutesAt4Kmh": round(total * 60 / 4000, 3),
            "minutesAt1Mps": round(total / 60, 3)}


def route_evidence(length, edges, origin, dest, ways, nodes, bounds, lon_lat):
    ordered_ways = []
    for a, b, segment_m, way in edges:
        if not ordered_ways or ordered_ways[-1]["wayId"] != way:
            ordered_ways.append({
                "wayId": way, "tags": ways[way].tags, "networkMeters": 0, "nodes": [a],
            })
        ordered_ways[-1]["networkMeters"] += segment_m
        ordered_ways[-1]["nodes"].append(b)
    for way in ordered_ways:
        way["networkMeters"] = round(way["networkMeters"], 3)
    traced_nodes = {node for a, b, _, _ in edges for node in (a, b) if node in nodes}
    trace_positions = [nodes[n].lon_lat for n in traced_nodes]
    trace_positions.extend((lon_lat(origin.xy), lon_lat(dest.xy)))
    return {
        **distance_result(length + origin.gap + dest.gap), "networkMeters": round(length, 3),
        "endpointConnectorsMeters": [round(origin.gap, 3), round(dest.gap, 3)],
        "crossingNodes": {n: nodes[n].tags for n in sorted(traced_nodes)
                          if nodes[n].tags.get("highway") == "crossing"
                          or "crossing" in nodes[n].tags},
        "mappedCrossingWays": [w["wayId"] for w in ordered_ways if w["tags"].get("footway") == "crossing"],
        "routePointsWithinDeclaredXmlBounds": all(
            any(box["minlon"] <= x <= box["maxlon"] and box["minlat"] <= y <= box["maxlat"]
                for box in bounds)
            for x, y in trace_positions
        ),
        "orderedWays": ordered_ways,
    }


def stop_alignment(raw, stops, project):
    data = (raw / STOP_XML).read_bytes()
    tree = ElementTree.fromstring(data.decode("euc-kr"))
    if not any(line.get("value1") == "2100051191" for line in tree.findall("line")):
        raise ValueError("The downloaded stop response does not contain bus route 2100051191")
    bus_stops = {line.attrib["value1"]: line for line in tree.findall("line")}
    alignment = {}
    for ident, stop in stops.items():
        stop_id = STOP_IDS[ident]
        row = bus_stops[stop_id]
        bims = float(row.attrib["text2"]), float(row.attrib["text3"])
        alignment[ident] = {
            "name": stop["name"], "lonLat": [stop["lon"], stop["lat"]],
            "bimsStopId": stop_id, "bimsName": row.attrib["text1"],
            "bimsGapMeters": round(meters(project(*bims), project(stop["lon"], stop["lat"])), 6),
        }
    return {"sha256": sha256(data).hexdigest(), "stops": alignment}


def line_alignment(raw, stop_points, project):
    data = (raw / LINE_XML).read_bytes()
    tree = ElementTree.fromstring(data.decode("euc-kr"))
    line = [project(float(row.attrib["value2"]), float(row.attrib["value3"]))
            for row in tree.findall("coord") if row.get("value1") == "2100051191"]
    segments = [(a, b) for a, b in pairwise(line) if a != b]
    # Report centerline proximity as transit evidence only.
    return {"sha256": sha256(data).hexdigest(), "points": len(line),
            "stopGapsMeters": {ident: round(min(project_to_segment(p, a, b)[2] for a, b in segments), 3)
                               for ident, p in stop_points.items()}}


def measure(raw, network):
    nodes, ways, sources, north_ids, shared = read_osm(raw)
    overpass = compare_overpass(raw, nodes, ways, north_ids)
    stops_by_id = {s["id"]: s for s in json.loads(network.read_text())["stops"]}
    stops = {ident: stops_by_id[ident] for ident in STOP_IDS}
    destination = next(reversed(stops))
    origin_point = stops[destination]
    lat_scale = 6371008.8 * pi / 180
    lon_scale = lat_scale * cos(origin_point["lat"] * pi / 180)

    def project(lon, lat):
        return ((lon - origin_point["lon"]) * lon_scale, (lat - origin_point["lat"]) * lat_scale)

    def lon_lat(xy):
        return [round(origin_point["lon"] + xy[0] / lon_scale, 8),
                round(origin_point["lat"] + xy[1] / lat_scale, 8)]

    points = {ident: project(*n.lon_lat) for ident, n in nodes.items()}
    stop_points = {ident: project(s["lon"], s["lat"]) for ident, s in stops.items()}
    barrier_ways = {
        ident: w for ident, w in ways.items()
        if w.tags.get("barrier") in {"fence", "wall", "hedge", "retaining_wall", "ditch", "guard_rail"}
    }
    barriers = [(points[a], points[b]) for w in barrier_ways.values() for a, b in pairwise(w.refs)
                if a in points and b in points and a != b]
    bounds = [source["bounds"] for source in sources.values()]

    def run_scenario(name, allow_general, hypothetical_open=False):
        segments, graph_info = make_segments(
            nodes, ways, allow_general, CONSTRUCTION_WAY if hypothetical_open else None,
        )
        nearest = {ident: nearest_snap(p, segments, ways, points, barriers)
                   for ident, p in stop_points.items()}
        runs = {}
        limits = [10, 20, STOP_LIMIT, 50, 150, 170] if allow_general and not hypothetical_open else [STOP_LIMIT]
        for limit in limits:
            accepted = {ident: snap for ident, snap in nearest.items() if snap and snap.gap <= limit}
            graph, anchors = split_graph(segments, points, accepted)
            routes = {}
            for ident in stops.keys() - {destination}:
                missing = [key for key in (ident, destination) if key not in anchors]
                if missing:
                    routes[ident] = {"route": None, "unattachedStops": missing}
                    continue
                path = shortest_path(graph, anchors[ident], anchors[destination])
                routes[ident] = {"route": (
                    route_evidence(*path, accepted[ident], accepted[destination], ways, nodes, bounds, lon_lat)
                    if path else None
                )}
                if path is None:
                    routes[ident]["reason"] = "no_directed_osm_node_path"
            runs[limit] = dict(sorted(routes.items()))
        return {"scenario": name, "graph": graph_info, "nearestGroundLevelSnaps": {
            ident: snap_result(snap, ways, lon_lat) for ident, snap in nearest.items()
        }, "routesByStopGapLimitMeters": runs}

    strict = run_scenario("mapped_walkways_and_local_roads", False)
    general = run_scenario("include_major_road_centerlines_without_sidewalk_evidence", True)
    reopened = run_scenario("hypothetical_reopening_of_construction_way_without_sidewalk_evidence", True, True)
    candidates = []
    for ident, result in strict["routesByStopGapLimitMeters"][STOP_LIMIT].items():
        route = result["route"]
        candidate = {"originId": ident, "destinationId": destination, "beforeWalk": None}
        if route and route["routePointsWithinDeclaredXmlBounds"]:
            candidate["beforeWalk"] = {"distanceMeters": route["distanceMeters"], "minutes": route["minutesAt4Kmh"]}
        elif route:
            candidate["reason"] = "route_leaves_declared_xml_bounds"
        elif destination in result.get("unattachedStops", []):
            candidate["reason"] = "destination_cannot_attach_to_current_pedestrian_graph_within_25_m"
        elif result.get("unattachedStops"):
            candidate["reason"] = "origin_cannot_attach_to_current_pedestrian_graph_within_25_m"
        else:
            candidate["reason"] = result["reason"]
        candidates.append(candidate)
    return {
        "xmlSources": sources, "xmlOverlap": shared,
        "mergedXml": {"nodes": len(nodes), "ways": len(ways),
                      "highwayWaysByType": Counter(w.tags["highway"] for w in ways.values() if "highway" in w.tags),
                      "mappedCrossingNodes": sum(n.tags.get("highway") == "crossing" for n in nodes.values()),
                      "mappedBarrierNodes": sum("barrier" in n.tags for n in nodes.values()),
                      "mappedLinearBarrierWays": len(barrier_ways)},
        "overpassComparison": overpass,
        "bimsStopAlignment": stop_alignment(raw, stops, project),
        "bimsLineAlignment": line_alignment(raw, stop_points, project),
        "scenarios": [strict, general, reopened],
        "adoptionCandidates": candidates,
    }


def self_test():
    assert way_exclusion({"highway": "footway", "access": "private", "foot": "yes"}, False, False) is None
    assert way_exclusion({"highway": "footway", "foot": "no"}, True, False) == "foot_restricted"
    assert way_exclusion({"highway": "construction", "foot": "yes"}, True, False) == "construction_or_proposed"
    assert way_exclusion({"highway": "tertiary", "sidewalk": "separate"}, True, False) == "map_separate_sidewalk"
    assert way_exclusion({"highway": "tertiary", "sidewalk:right": "yes"}, False, False) is None
    assert way_exclusion({"highway": "footway", "footway": "crossing", "crossing": "no"}, False, False)
    assert node_blocked({"barrier": "gate"}) and not node_blocked({"barrier": "gate", "foot": "yes"})
    assert node_blocked({"foot:conditional": "no @ (Mo-Fr)"})
    assert directions({"oneway": "yes"}) == (True, True)
    assert directions({"oneway:foot": "-1"}) == (False, True)
    assert intersects((0, 0), (2, 0), (1, -1), (1, 1))
    points = {"1": (0, 0), "2": (10, 0), "3": (10, 0), "4": (20, 0)}
    first = Segment("1", "1", "2", True, False)
    second = Segment("2", "3", "4", True, True)
    graph, anchors = split_graph([first, second], points, {
        "start": Snap(first, 0.2, (2, 0), 0), "end": Snap(first, 0.8, (8, 0), 0),
    })
    assert abs(shortest_path(graph, anchors["start"], anchors["end"])[0] - 6) < 1e-9
    assert shortest_path(graph, anchors["end"], anchors["start"]) is None
    assert shortest_path(graph, anchors["start"], "4") is None
    nodes = {"1": Node((0, 0), {}), "2": Node((10, 0), {"crossing": "no"}),
             "3": Node((10, 10), {})}
    ways = {"1": Way(("1", "2"), {"highway": "tertiary"}, ""),
            "2": Way(("2", "3"), {"highway": "footway"}, "")}
    segments, _ = make_segments(nodes, ways, general_roads=True)
    assert [s.way for s in segments] == ["1"]
    assert nearest_snap((5, 1), [first], {"1": Way(("1", "2"), {}, "")}, points,
                        [((4, 0.5), (6, 0.5))]) is None
    assert nearest_snap((5, 1), [first], {"1": Way(("1", "2"), {"bridge": "yes"}, "")},
                        points, []) is None
    print("walk policy and topology self-test OK")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--raw-dir", type=Path, default=ROOT / ".raw-sources")
    parser.add_argument("--network", type=Path, default=ROOT / "data/network.json")
    parser.add_argument("--self-test", action="store_true")
    args = parser.parse_args()
    if args.self_test:
        self_test()
    else:
        print(json.dumps(measure(args.raw_dir, args.network), ensure_ascii=False, indent=2))

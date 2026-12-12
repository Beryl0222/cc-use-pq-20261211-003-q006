import { order } from "../values.js";
import { next, subtract, type Booking } from "./calendar.js";
import { connection, type Guide, type Route } from "../editor/route-book.js";
import { copyFor, type EditorialFile } from "../editor/edits.js";
import type { Position } from "../ingest/records.js";

export interface PrintedStop {
  stop: string;
  text: string;
  edition: number;
  digest: string;
  source: Position;
  visit: Booking;
  walk?: Booking;
  leg: "outward" | "return";
}
export interface GateUse {
  from: string;
  to: string;
  window: { from: number; to: number };
  walk: Booking;
}
export interface Issue {
  stop: string;
  reason: "missing" | "contested" | "old_base" | "disconnected" | "closed_link" | "closed_stop" | "return_pending";
  leg: "outward" | "return";
  blocker?: Position;
  gate?: string;
}
export interface Itinerary {
  route: string;
  language: string;
  requested: { from: number; to: number };
  state: "available" | "needs_material" | "return_pending";
  ribbon: PrintedStop[];
  gates: GateUse[];
  issues: Issue[];
}

function itinerary(route: Route, settings: Guide, file: EditorialFile): Itinerary {
  const ribbon: PrintedStop[] = [];
  const gates: GateUse[] = [];
  const issues: Issue[] = [];
  let arrival = route.first;
  let preceding: string | undefined;
  let interrupted = false;
  // The return leg starts at the last stop visited for the first time.
  const turnaround = route.stops.reduce((far, key, index) =>
    route.stops.indexOf(key) === index ? index : far, -1);
  for (let index = 0; index < route.stops.length; index++) {
    const key = route.stops[index];
    const leg: "outward" | "return" = index > turnaround ? "return" : "outward";
    const stop = settings.stops.get(key)!;
    const source = copyFor(file, key, route.language);
    if (source.state !== "ready") {
      issues.push({ stop: key, reason: source.state, leg });
    }
    if (interrupted) {
      continue;
    }
    let walk: Booking | undefined;
    if (preceding) {
      const edge = settings.links.get(connection(preceding, key));
      if (!edge) {
        issues.push({ stop: key, reason: "disconnected", leg });
        interrupted = true;
        continue;
      }
      walk = next(edge.windows, arrival, route.latest, edge.minutes);
      if (!walk) {
        issues.push({ stop: key, reason: leg === "return" ? "return_pending" : "closed_link",
          leg, gate: connection(preceding, key) });
        interrupted = true;
        continue;
      }
      const opening = edge.windows.find(window => walk!.from >= window.from && walk!.to <= window.to)!;
      gates.push({ from: preceding, to: key, window: { from: opening.from, to: opening.to }, walk });
      arrival = walk.to;
    }
    const closure = file.closures.get(key) ?? [];
    const slots = subtract(stop.windows, closure.map(item => item.window));
    const duration = route.timings.get(key) ?? stop.minutes;
    const visit = next(slots, arrival, route.latest, duration);
    if (!visit) {
      const notice = closure.find(item => item.window.from < route.latest && item.window.to > arrival);
      issues.push({ stop: key, reason: leg === "return" ? "return_pending" : "closed_stop",
        leg, ...(notice ? { blocker: notice.span } : {}) });
      interrupted = true;
      continue;
    }
    if (source.state === "ready") {
      const row = source.entry;
      ribbon.push({ stop: key, text: row.text, edition: row.revision, digest: row.digest, source: row.span,
        visit, ...(walk ? { walk } : {}), leg });
    }
    arrival = visit.to;
    preceding = key;
  }
  const returnFault = issues.some(item => item.leg === "return" &&
    ["return_pending", "disconnected", "closed_stop"].includes(item.reason));
  const state = returnFault ? "return_pending" :
    issues.length > 0 ? "needs_material" : "available";
  return { route: route.route, language: route.language, requested: { from: route.first, to: route.latest },
    state, ribbon, gates, issues };
}

export function walks(settings: Guide, file: EditorialFile) {
  return settings.routes.slice().sort((a, b) => order(a.route, b.route)).map(row => itinerary(row, settings, file));
}

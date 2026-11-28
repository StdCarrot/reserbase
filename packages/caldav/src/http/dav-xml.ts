import { SaxesParser, type SaxesTagNS } from "saxes";

import type { DavPropertySelection } from "../resources/discovery.js";

const DAV = "DAV:";
const CALDAV = "urn:ietf:params:xml:ns:caldav";

interface Element {
  tag: SaxesTagNS;
  children: Element[];
  text: string;
}

function parse(source: string): Element {
  const stack: Element[] = [];
  let root: Element | undefined;
  const parser = new SaxesParser({ xmlns: true });
  const invalid = () => { throw new TypeError("Invalid DAV XML."); };
  parser.on("doctype", invalid);
  parser.on("error", invalid);
  parser.on("opentag", (tag) => {
    if (stack.length >= 16) invalid();
    const element: Element = { tag, children: [], text: "" };
    const parent = stack.at(-1);
    if (parent !== undefined) parent.children.push(element);
    else root = element;
    stack.push(element);
  });
  const text = (value: string) => {
    const current = stack.at(-1);
    if (current !== undefined) current.text += value;
  };
  parser.on("text", text);
  parser.on("cdata", text);
  parser.on("closetag", () => { stack.pop(); });
  parser.write(source).close();
  if (root === undefined) throw new TypeError("DAV XML root is missing.");
  return root;
}

function is(element: Element | undefined, namespace: string, name: string) {
  return element?.tag.uri === namespace && element.tag.local === name;
}

function contents(element: Element) {
  if (element.text.trim() !== "") throw new TypeError("Unexpected DAV XML text.");
  return element.children;
}

function leaf(element: Element) {
  if (element.children.length !== 0) throw new TypeError("Unexpected DAV XML child.");
  return element.text.trim();
}

function propertySelection(element: Element): DavPropertySelection {
  if (is(element, DAV, "allprop") || is(element, DAV, "propname")) {
    if (leaf(element) !== "") throw new TypeError("Unexpected DAV XML selector value.");
    return { kind: element.tag.local as "allprop" | "propname" };
  }
  if (element.tag.uri !== DAV || element.tag.local !== "prop") {
    throw new TypeError("DAV XML property selection is invalid.");
  }
  const properties = new Map<string, { name: string; namespace: string }>();
  for (const property of contents(element)) {
    if (leaf(property) !== "") throw new TypeError("Unexpected DAV XML property value.");
    const { local: name, uri: namespace } = property.tag;
    properties.set(`${namespace}\0${name}`, { name, namespace });
  }
  if (properties.size === 0) throw new TypeError("DAV XML properties are missing.");
  return { kind: "prop", properties: [...properties.values()] };
}

export function parsePropfindBody(source: string): DavPropertySelection {
  if (source.trim() === "") return { kind: "allprop" };
  const root = parse(source);
  const [selector, ...rest] = contents(root);
  if (!is(root, DAV, "propfind") || selector === undefined || rest.length > 0) {
    throw new TypeError("Invalid DAV PROPFIND.");
  }
  return propertySelection(selector);
}

interface TimeRange {
  start: number;
  end: number;
}

function instant(value: string | undefined, fallback: number) {
  if (value === undefined) return fallback;
  const match = /^(\d{4})(\d\d)(\d\d)T(\d\d)(\d\d)(\d\d)Z$/u.exec(value);
  if (match === null) throw new TypeError("Invalid CalDAV time range.");
  const iso = `${match[1]}-${match[2]}-${match[3]}T${match[4]}:${match[5]}:${match[6]}.000Z`;
  const date = new Date(iso);
  if (!Number.isFinite(date.getTime()) || date.toISOString() !== iso) {
    throw new TypeError("Invalid CalDAV time range.");
  }
  return date.getTime();
}

function attribute(element: Element, name: string) {
  return element.tag.attributes[name]?.value;
}

function rangeFromFilter(filter: Element): TimeRange | undefined {
  const [calendar, ...filterRest] = contents(filter);
  if (calendar === undefined || filterRest.length > 0 || !is(calendar, CALDAV, "comp-filter")
    || attribute(calendar, "name") !== "VCALENDAR") {
    throw new TypeError("Unsupported CalDAV component filter.");
  }
  const [event, ...calendarRest] = contents(calendar);
  if (event === undefined) return undefined;
  if (calendarRest.length > 0 || !is(event, CALDAV, "comp-filter")
    || attribute(event, "name") !== "VEVENT") {
    throw new TypeError("Unsupported CalDAV component filter.");
  }
  const [range, ...eventRest] = contents(event);
  if (range === undefined) return undefined;
  if (eventRest.length > 0 || !is(range, CALDAV, "time-range") || leaf(range) !== "") {
    throw new TypeError("Unsupported CalDAV event filter.");
  }
  const start = instant(attribute(range, "start"), -Infinity);
  const end = instant(attribute(range, "end"), Infinity);
  if (start >= end || (start === -Infinity && end === Infinity)) {
    throw new TypeError("Invalid CalDAV time range.");
  }
  return { start, end };
}

export type DavReport =
  | { kind: "calendar-query"; selection: DavPropertySelection; range?: TimeRange }
  | { kind: "calendar-multiget"; selection: DavPropertySelection; hrefs: string[] }
  | { kind: "sync-collection"; selection: DavPropertySelection; since?: string };

export function parseReport(source: string): DavReport {
  const root = parse(source);
  const children = contents(root);
  const props = children.filter((child) => is(child, DAV, "prop"));
  if (props.length !== 1) throw new TypeError("Invalid DAV REPORT property selection.");
  const selection = propertySelection(props[0]!);
  const arguments_ = children.filter((child) => child !== props[0]);
  const { uri, local } = root.tag;
  if (uri === CALDAV && local === "calendar-multiget") {
    if (arguments_.length === 0 || arguments_.length > 256 || arguments_.some((child) => !is(child, DAV, "href"))) {
      throw new TypeError("Invalid CalDAV multiget.");
    }
    const hrefs = arguments_.map(leaf);
    if (hrefs.includes("")) throw new TypeError("Missing CalDAV href.");
    return { kind: local, selection, hrefs };
  }
  if (uri === CALDAV && local === "calendar-query") {
    const [filter, ...rest] = arguments_;
    if (filter === undefined) return { kind: local, selection };
    if (rest.length > 0 || !is(filter, CALDAV, "filter")) {
      throw new TypeError("Invalid CalDAV query.");
    }
    const range = rangeFromFilter(filter);
    return { kind: local, selection, ...(range === undefined ? {} : { range }) };
  }
  if (uri === DAV && local === "sync-collection") {
    const tokens = arguments_.filter((child) => is(child, DAV, "sync-token"));
    const levels = arguments_.filter((child) => is(child, DAV, "sync-level"));
    if (tokens.length !== 1 || levels.length > 1 || tokens.length + levels.length !== arguments_.length
      || (levels[0] !== undefined && leaf(levels[0]) !== "1")) {
      throw new TypeError("Unsupported DAV sync request.");
    }
    const since = leaf(tokens[0]!);
    return { kind: local, selection, ...(since === "" ? {} : { since }) };
  }
  throw new TypeError("Unsupported DAV REPORT.");
}

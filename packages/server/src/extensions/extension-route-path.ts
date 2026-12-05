const PARAMETER = /^\{([A-Za-z][A-Za-z0-9_]*)\}$/u;
const RESERVED_PARAMETERS = new Set(["constructor", "prototype"]);

export function extensionParameterName(segment: string) {
  return PARAMETER.exec(segment)?.[1];
}

export function extensionPathSegments(path: string) {
  const segments = path.slice(1).split("/");
  const names = new Set<string>();
  for (const segment of segments) {
    if (!/[{}]/u.test(segment)) continue;
    const name = extensionParameterName(segment);
    if (name === undefined || RESERVED_PARAMETERS.has(name) || names.has(name)) {
      throw new TypeError("Extension route path has an invalid parameter.");
    }
    names.add(name);
  }
  return Object.freeze(segments);
}

export function staticSegmentCount(segments: readonly string[]) {
  return segments.filter((segment) => extensionParameterName(segment) === undefined).length;
}

export function routeTemplatesConflict(
  left: Readonly<{ method: string; segments: readonly string[] }>,
  right: Readonly<{ method: string; segments: readonly string[] }>,
) {
  if (left.segments.length !== right.segments.length
    || staticSegmentCount(left.segments) !== staticSegmentCount(right.segments)) return false;
  let sameShape = true;
  let sameSpelling = true;
  for (const [index, leftSegment] of left.segments.entries()) {
    const rightSegment = right.segments[index]!;
    if (leftSegment === rightSegment) continue;
    sameSpelling = false;
    const leftIsParameter = extensionParameterName(leftSegment) !== undefined;
    const rightIsParameter = extensionParameterName(rightSegment) !== undefined;
    if (!leftIsParameter && !rightIsParameter) return false;
    if (leftIsParameter !== rightIsParameter) sameShape = false;
  }
  return left.method === right.method || (sameShape && !sameSpelling);
}

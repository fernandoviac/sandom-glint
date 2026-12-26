// The bounds of a Path message (docs/resources.md, "Path"): the box of the
// segments of the path text in f64, for a stroke grown on each side by the
// stroke's outset, then rounded once to f32. Each step is the f64
// operation, in the order, that the definition gives; only cos and sin of
// an arc's rotation come from the platform (Math.cos, Math.sin).
//
//   import { pathBounds } from "./glint-path-bounds.js";
//   pathBounds({ text: "M0 0 A10 10 0 0 1 20 0", strokeKind: 0 });
//   // → [0, -10, 20, 0]
//
// The fields are those of the path record: strokeKind (0 fill, 1 stroke),
// strokeWidth and miterLimit (f32 values), cap (0 butt, 1 round, 2 square)
// and join (0 miter, 1 round, 2 bevel). The fill rule and the dashes do not
// change the bounds. The result is [min x, min y, max x, max y], each an
// f32 value.

const encoder = new TextEncoder();

// The f32 step distance between two f32 values: 0 for equal values, 1 for
// adjacent values, Infinity when either is NaN.
export function f32Steps(left, right) {
  if (Number.isNaN(left) || Number.isNaN(right)) return Infinity;
  return Math.abs(f32Order(left) - f32Order(right));
}

function f32Order(value) {
  const bits = new Uint32Array(new Float32Array([value]).buffer)[0];
  return bits >= 0x80000000 ? -(bits - 0x80000000) : bits;
}

// The bounds of a Path message's path, as four f32 values.
export function pathBounds({ text, strokeKind = 0, strokeWidth = 0, cap = 0, join = 0, miterLimit = 4 }) {
  const bytes = typeof text === "string" ? encoder.encode(text) : text;
  const width = Math.fround(strokeWidth);
  const miter = strokeKind === 1 && join === 0 ? { width, limit: Math.fround(miterLimit) } : null;
  const box = segmentBox(bytes.subarray(0, validLength(bytes)), miter);
  if (box.segments === 0) return [0, 0, 0, 0];
  if (strokeKind !== 1) {
    if (!(box.maxX > box.minX && box.maxY > box.minY)) return [0, 0, 0, 0];
    return [box.minX, box.minY, box.maxX, box.maxY].map(Math.fround);
  }
  if (!(width > 0)) return [0, 0, 0, 0];
  let outset = width * 0.5;
  if (cap === 2) outset = outset * Math.SQRT2;
  return [
    Math.min(box.minX - outset, box.tipMinX),
    Math.min(box.minY - outset, box.tipMinY),
    Math.max(box.maxX + outset, box.tipMaxX),
    Math.max(box.maxY + outset, box.tipMaxY),
  ].map(Math.fround);
}

// The kinds of the segments of a path text and the length of its shortest
// segment that is longer than 0 (the distance from its start to its end):
// { lines, curves, arcs, shortest }. The conformance coverage
// (tools/glint-coverage.js) uses it to find curves, arcs and very short
// segments in the paths of a clip.
export function pathSegments(text) {
  const bytes = typeof text === "string" ? encoder.encode(text) : text;
  const facts = { lines: 0, curves: 0, arcs: 0, shortest: Infinity };
  let currentX = 0, currentY = 0;
  const to = (kind, x, y) => {
    facts[kind]++;
    const length = Math.hypot(x - currentX, y - currentY);
    if (length > 0) facts.shortest = Math.min(facts.shortest, length);
    currentX = x;
    currentY = y;
  };
  parse(bytes.subarray(0, validLength(bytes)), {
    move(x, y) {
      currentX = x;
      currentY = y;
    },
    line: (x, y) => to("lines", x, y),
    close() {},
    quadratic: (_controlX, _controlY, x, y) => to("curves", x, y),
    cubic: (_firstX, _firstY, _secondX, _secondY, x, y) => to("curves", x, y),
    arc: (_arc, x, y) => to("arcs", x, y),
  });
  return facts;
}

// The length of the valid prefix of path data: the data before the command
// that holds the first error (SVG 2, "Error handling in path data"). When
// that prefix still holds an error at its own end, nothing is valid.
function validLength(bytes) {
  let length = bytes.length;
  for (;;) {
    const parsed = parse(bytes.subarray(0, length), null);
    if (parsed.ok) return length;
    if (parsed.commandStart >= length) return 0;
    length = parsed.commandStart;
  }
}

// The box of the segments, and with `miter` ({ width, limit } of a stroke
// with miter joins) the box of the miter tips.
function segmentBox(bytes, miter) {
  const box = {
    minX: Infinity, minY: Infinity, maxX: -Infinity, maxY: -Infinity, segments: 0,
    tipMinX: Infinity, tipMinY: Infinity, tipMaxX: -Infinity, tipMaxY: -Infinity,
  };
  const point = (x, y) => {
    box.minX = Math.min(box.minX, x);
    box.minY = Math.min(box.minY, y);
    box.maxX = Math.max(box.maxX, x);
    box.maxY = Math.max(box.maxY, y);
  };
  let currentX = 0, currentY = 0, startX = 0, startY = 0;
  // The first and the last direction of the subpath (null when none).
  let first = null, last = null;
  const tip = (x, y, [ax, ay], [bx, by]) => {
    const point = miterTip(x, y, ax, ay, bx, by, miter);
    if (point === null) return;
    box.tipMinX = Math.min(box.tipMinX, point[0]);
    box.tipMinY = Math.min(box.tipMinY, point[1]);
    box.tipMaxX = Math.max(box.tipMaxX, point[0]);
    box.tipMaxY = Math.max(box.tipMaxY, point[1]);
  };
  // A segment from the current point with start and end directions; a
  // segment without a direction (0, 0) has no join.
  const directions = (start, end) => {
    if (miter === null || (start[0] === 0 && start[1] === 0)) return;
    if (last !== null) tip(currentX, currentY, last, start);
    else first = start;
    last = end;
  };
  const segment = (x, y) => {
    point(currentX, currentY);
    point(x, y);
    currentX = x;
    currentY = y;
    box.segments++;
  };
  const line = (x, y) => {
    directions([x - currentX, y - currentY], [x - currentX, y - currentY]);
    segment(x, y);
  };
  // The directions of a curve through the control points `points` to x, y.
  const curve = (points, x, y) => {
    const start = direction(currentX, currentY, [...points, [x, y]]);
    const end = direction(x, y, [...points.slice().reverse(), [currentX, currentY]]);
    directions(start, [-end[0], -end[1]]);
    segment(x, y);
  };
  const axis = (minimum, maximum, name) => {
    if (name === "x") {
      box.minX = Math.min(box.minX, minimum);
      box.maxX = Math.max(box.maxX, maximum);
    } else {
      box.minY = Math.min(box.minY, minimum);
      box.maxY = Math.max(box.maxY, maximum);
    }
  };
  parse(bytes, {
    move(x, y) {
      currentX = startX = x;
      currentY = startY = y;
      first = last = null;
    },
    line,
    // A closed subpath joins its last direction to its first.
    close() {
      if (first !== null && last !== null) tip(startX, startY, last, first);
      first = last = null;
    },
    quadratic(controlX, controlY, x, y) {
      const [minX, maxX] = quadraticAxis(currentX, controlX, x);
      axis(minX, maxX, "x");
      const [minY, maxY] = quadraticAxis(currentY, controlY, y);
      axis(minY, maxY, "y");
      curve([[controlX, controlY], [controlX, controlY]], x, y);
    },
    cubic(firstX, firstY, secondX, secondY, x, y) {
      const [minX, maxX] = cubicAxis(currentX, firstX, secondX, x);
      axis(minX, maxX, "x");
      const [minY, maxY] = cubicAxis(currentY, firstY, secondY, y);
      axis(minY, maxY, "y");
      curve([[firstX, firstY], [secondX, secondY]], x, y);
    },
    arc(arc, x, y) {
      const { start, end } = arcExtremes(arc, axis);
      directions(start, end);
      segment(x, y);
    },
  });
  return box;
}

// The direction from x0, y0 to the first point of `points` that differs
// from it; 0, 0 when none differs.
function direction(x0, y0, points) {
  for (const [x, y] of points.slice(0, -1)) {
    if (!(x === x0 && y === y0)) return [x - x0, y - y0];
  }
  const [x, y] = points[points.length - 1];
  return [x - x0, y - y0];
}

// The tip of the miter join at x, y from direction a to direction b, or
// null: a join without a turn has none, and a join whose miter ratio
// 2 / |q| passes the miter limit (with 2^-11 of slack) is a bevel. The tip
// lies at w / |q|² along q, the sum of the two outer unit normals.
function miterTip(x, y, ax, ay, bx, by, { width, limit }) {
  let length = Math.sqrt(ax * ax + ay * ay);
  ax = ax / length;
  ay = ay / length;
  length = Math.sqrt(bx * bx + by * by);
  bx = bx / length;
  by = by / length;
  const cross = ax * by - ay * bx;
  if (cross === 0) return null;
  if (((1 + (ax * bx + ay * by)) * (limit * limit)) * 1.00048828125 < 2) return null;
  const qx = cross > 0 ? ay + by : -(ay + by);
  const qy = cross > 0 ? -(ax + bx) : ax + bx;
  const scale = width / (qx * qx + qy * qy);
  return [x + qx * scale, y + qy * scale];
}

// The minimum and the maximum of one axis of a quadratic curve: its end
// points, and the curve at the parameter where its derivative is 0.
function quadraticAxis(start, control, end) {
  let minimum = Math.min(start, end), maximum = Math.max(start, end);
  const denominator = (start - 2 * control) + end;
  if (denominator === 0) return [minimum, maximum];
  const t = (start - control) / denominator;
  if (t > 0 && t < 1) {
    const inverse = 1 - t;
    const value = (inverse * inverse) * start + (((2 * inverse) * t) * control + (t * t) * end);
    minimum = Math.min(minimum, value);
    maximum = Math.max(maximum, value);
  }
  return [minimum, maximum];
}

// The minimum and the maximum of one axis of a cubic curve: its end
// points, and the curve at each root of its derivative inside (0, 1).
function cubicAxis(start, first, second, end) {
  const range = [Math.min(start, end), Math.max(start, end)];
  const at = (t) => {
    if (!(t > 0 && t < 1)) return;
    const inverse = 1 - t;
    const value = ((inverse * inverse) * inverse) * start +
      ((((3 * inverse) * inverse) * t) * first + ((((3 * inverse) * t) * t) * second + ((t * t) * t) * end));
    range[0] = Math.min(range[0], value);
    range[1] = Math.max(range[1], value);
  };
  const quadratic = ((3 * (first - second)) - start) + end;
  const linear = 2 * ((start - 2 * first) + second);
  const constant = first - start;
  if (quadratic === 0) {
    if (linear !== 0) at(-constant / linear);
    return range;
  }
  const discriminant = linear * linear - 4 * (quadratic * constant);
  if (discriminant < 0) return range;
  const root = -0.5 * (linear + Math.sign(linear || 1 / linear) * Math.sqrt(discriminant));
  at(root / quadratic);
  if (root !== 0) at(constant / root);
  return range;
}

// The extremes of an elliptical arc that lie on it, without the end
// points: the centre parameterization of SVG 2 ("Elliptical arc
// implementation notes"), then, for each axis, the two extremes of the
// ellipse, each kept when its direction on the unit circle lies on the arc.
// `axis(minimum, maximum, "x" or "y")` widens one axis of the box. Returns
// the arc's directions at its start and its end.
function arcExtremes({ x1, y1, rx, ry, degrees, large, sweep, x2, y2 }, axis) {
  const angle = (degrees - 360 * Math.trunc(degrees / 360)) * 0.017453292519943295;
  const cosine = Math.cos(angle), sine = Math.sin(angle);
  const halfX = 0.5 * (x1 - x2), halfY = 0.5 * (y1 - y2);
  const px = cosine * halfX + sine * halfY;
  const py = cosine * halfY - sine * halfX;
  const lambda = (px * px) / (rx * rx) + (py * py) / (ry * ry);
  let coefficient = 0;
  if (lambda > 1) {
    const root = Math.sqrt(lambda);
    rx = rx * root;
    ry = ry * root;
  } else {
    const rx2 = rx * rx, ry2 = ry * ry;
    coefficient = Math.sqrt(Math.max(0,
      ((rx2 * ry2 - rx2 * (py * py)) - ry2 * (px * px)) / (rx2 * (py * py) + ry2 * (px * px))));
    if (large === sweep) coefficient = -coefficient;
  }
  const centerPX = ((coefficient * rx) * py) / ry;
  const centerPY = -(((coefficient * ry) * px) / rx);
  const centerX = (cosine * centerPX - sine * centerPY) + 0.5 * (x1 + x2);
  const centerY = (sine * centerPX + cosine * centerPY) + 0.5 * (y1 + y2);
  const ux = (px - centerPX) / rx, uy = (py - centerPY) / ry;
  const vx = (-px - centerPX) / rx, vy = (-py - centerPY) / ry;
  // The pseudo-angle in [0, 4) from u to (x, y), turning in the sweep
  // direction.
  const turn = (x, y) => {
    let cross = ux * y - uy * x;
    if (!sweep) cross = -cross;
    const dot = ux * x + uy * y;
    const sum = Math.abs(cross) + Math.abs(dot);
    return cross >= 0 ? 1 - dot / sum : 3 + dot / sum;
  };
  const end = turn(vx, vy);
  const ax = rx * cosine, ay = rx * sine, bx = -(ry * sine), by = ry * cosine;
  const extentX = Math.sqrt(ax * ax + bx * bx);
  if (turn(ax, bx) <= end) axis(Infinity, centerX + extentX, "x");
  if (turn(-ax, -bx) <= end) axis(centerX - extentX, -Infinity, "x");
  const extentY = Math.sqrt(ay * ay + by * by);
  if (turn(ay, by) <= end) axis(Infinity, centerY + extentY, "y");
  if (turn(-ay, -by) <= end) axis(centerY - extentY, -Infinity, "y");
  // B cos t - A sin t at u and at v, against it for a negative sweep.
  const sign = sweep ? 1 : -1;
  return {
    start: [sign * (bx * ux - ax * uy), sign * (by * ux - ay * uy)],
    end: [sign * (bx * vx - ax * vy), sign * (by * vx - ay * vy)],
  };
}

// SVG 2 path data: M L H V C S Q T A Z, absolute and relative, implicit
// command repetition, the reflected control points of S and T, and a
// drawing command after Z that starts a new subpath at the closing point.
// Calls the callbacks of `sink` (or none) and returns whether the data is
// valid, and where the command that holds an error starts.
function parse(bytes, sink) {
  let at = 0, comma = false, number = 0;
  const peek = () => (at < bytes.length ? bytes[at] : -1);
  const isWhitespace = (byte) => byte === 0x20 || byte === 0x09 || byte === 0x0A || byte === 0x0C || byte === 0x0D;
  const isDigit = (byte) => byte >= 0x30 && byte <= 0x39;
  const isLetter = (byte) => byte >= 0 && ((byte & 0xDF) - 0x41) >>> 0 < 26;
  const isCommand = (byte) => "MZLHVCSQTA".includes(String.fromCharCode(byte & 0xDF));
  const skipWhitespace = () => { while (isWhitespace(peek())) at++; };
  const skipSeparator = () => {
    skipWhitespace();
    if (peek() === 0x2C) {
      at++;
      comma = true;
      skipWhitespace();
    }
  };
  const argument = () => {
    if (!readNumber()) return false;
    comma = false;
    skipSeparator();
    return true;
  };
  const flag = () => {
    const byte = peek();
    if (byte !== 0x30 && byte !== 0x31) return -1;
    at++;
    comma = false;
    skipSeparator();
    return byte - 0x30;
  };
  // A number converts as its first 15 significant digits times a power of
  // ten, in f64 steps: one rounding when the digits carry the number and
  // the exponent lies within ±22.
  function readNumber() {
    const start = at;
    let byte = peek(), negative = false, digits = 0, mantissa = 0, exponent = 0;
    if (byte === 0x2B || byte === 0x2D) {
      negative = byte === 0x2D;
      at++;
    }
    for (byte = peek(); isDigit(byte); byte = peek()) {
      if (mantissa < 9e14) mantissa = mantissa * 10 + (byte - 0x30);
      else exponent++;
      digits++;
      at++;
    }
    if (byte === 0x2E) {
      at++;
      for (byte = peek(); isDigit(byte); byte = peek()) {
        if (mantissa < 9e14) {
          mantissa = mantissa * 10 + (byte - 0x30);
          exponent--;
        }
        digits++;
        at++;
      }
    }
    if (digits === 0) {
      at = start;
      return false;
    }
    if ((byte & 0xDF) === 0x45) {
      at++;
      byte = peek();
      let power = 0, powerNegative = false, powerDigits = 0;
      if (byte === 0x2B || byte === 0x2D) {
        powerNegative = byte === 0x2D;
        at++;
      }
      for (byte = peek(); isDigit(byte); byte = peek()) {
        if (power < 100000) power = power * 10 + (byte - 0x30);
        powerDigits++;
        at++;
      }
      if (powerDigits === 0) {
        at = start;
        return false;
      }
      exponent = powerNegative ? exponent - power : exponent + power;
    }
    const value = scaleDecimal(mantissa, exponent);
    if (value === Infinity) {
      at = start;
      return false;
    }
    number = negative ? -value : value;
    return true;
  }

  let commandStart = 0;
  const malformed = () => ({ ok: false, commandStart });
  skipWhitespace();
  const first = peek();
  if (first < 0) return { ok: true, commandStart };
  if ((first & 0xDF) !== 0x4D) return malformed();
  let command = 0, needMove = false, previousKind = 0;
  let userX = 0, userY = 0, startX = 0, startY = 0, controlX = 0, controlY = 0, contourSegments = 0;
  const lineTo = (x, y) => {
    sink?.line(x, y);
    contourSegments++;
  };
  for (;;) {
    commandStart = at;
    const byte = peek();
    if (byte < 0) return comma ? malformed() : { ok: true, commandStart };
    if (isLetter(byte)) {
      if (comma || !isCommand(byte)) return malformed();
      command = byte;
      at++;
      skipWhitespace();
    } else if ((command & 0xDF) === 0x5A) {
      return malformed();
    }
    const upper = command & 0xDF;
    const relative = command !== upper;
    const originX = relative ? userX : 0, originY = relative ? userY : 0;
    if (upper === 0x5A) {
      if (contourSegments) {
        lineTo(startX, startY);
        sink?.close();
      }
      userX = startX;
      userY = startY;
      needMove = true;
      previousKind = 0;
      continue;
    }
    if (upper === 0x4D) {
      if (!argument()) return malformed();
      const x = originX + number;
      if (!argument()) return malformed();
      const y = originY + number;
      sink?.move(x, y);
      userX = startX = x;
      userY = startY = y;
      contourSegments = 0;
      needMove = false;
      previousKind = 0;
      command = 0x4C + (relative ? 0x20 : 0);
      continue;
    }
    if (needMove) {
      sink?.move(userX, userY);
      startX = userX;
      startY = userY;
      contourSegments = 0;
      needMove = false;
    }
    if (upper === 0x4C || upper === 0x48 || upper === 0x56) {
      let x = userX, y = userY;
      if (upper !== 0x56) {
        if (!argument()) return malformed();
        x = originX + number;
      }
      if (upper !== 0x48) {
        if (!argument()) return malformed();
        y = originY + number;
      }
      lineTo(x, y);
      userX = x;
      userY = y;
      previousKind = 0;
      continue;
    }
    if (upper === 0x43 || upper === 0x53) {
      let x1 = userX, y1 = userY;
      if (upper === 0x43) {
        if (!argument()) return malformed();
        x1 = originX + number;
        if (!argument()) return malformed();
        y1 = originY + number;
      } else if (previousKind === 1) {
        x1 = 2 * userX - controlX;
        y1 = 2 * userY - controlY;
      }
      const values = [];
      for (let index = 0; index < 4; index++) {
        if (!argument()) return malformed();
        values.push((index % 2 ? originY : originX) + number);
      }
      const [x2, y2, x, y] = values;
      sink?.cubic(x1, y1, x2, y2, x, y);
      contourSegments++;
      controlX = x2;
      controlY = y2;
      userX = x;
      userY = y;
      previousKind = 1;
      continue;
    }
    if (upper === 0x51 || upper === 0x54) {
      let x1 = userX, y1 = userY;
      if (upper === 0x51) {
        if (!argument()) return malformed();
        x1 = originX + number;
        if (!argument()) return malformed();
        y1 = originY + number;
      } else if (previousKind === 2) {
        x1 = 2 * userX - controlX;
        y1 = 2 * userY - controlY;
      }
      if (!argument()) return malformed();
      const x = originX + number;
      if (!argument()) return malformed();
      const y = originY + number;
      sink?.quadratic(x1, y1, x, y);
      contourSegments++;
      controlX = x1;
      controlY = y1;
      userX = x;
      userY = y;
      previousKind = 2;
      continue;
    }
    // A: rx ry x-axis-rotation large-arc-flag sweep-flag x y
    if (!argument()) return malformed();
    const rx = Math.abs(number);
    if (!argument()) return malformed();
    const ry = Math.abs(number);
    if (!argument()) return malformed();
    const degrees = number;
    const large = flag();
    if (large < 0) return malformed();
    const sweep = flag();
    if (sweep < 0) return malformed();
    if (!argument()) return malformed();
    const x = originX + number;
    if (!argument()) return malformed();
    const y = originY + number;
    // Equal end points omit the arc; a zero radius makes it a line.
    if (!(userX === x && userY === y)) {
      if (rx === 0 || ry === 0) lineTo(x, y);
      else {
        sink?.arc({ x1: userX, y1: userY, rx, ry, degrees, large, sweep, x2: x, y2: y }, x, y);
        contourSegments++;
      }
    }
    userX = x;
    userY = y;
    previousKind = 0;
  }
}

// mantissa × 10^exponent in f64 steps of at most 10^22.
function scaleDecimal(mantissa, exponent) {
  if (mantissa === 0) return 0;
  if (exponent >= 0) {
    while (exponent > 22) {
      mantissa *= 1e22;
      exponent -= 22;
    }
    return mantissa * 10 ** exponent;
  }
  exponent = -exponent;
  while (exponent > 22) {
    mantissa /= 1e22;
    exponent -= 22;
  }
  return mantissa / 10 ** exponent;
}

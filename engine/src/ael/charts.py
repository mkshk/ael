"""Charts as SVG pictures (decision 0025): bar, line and pie charts from labels and series of numbers, for
document.insert_chart and data.chart. Standard library only; the picture names no font file and loads nothing.

    svg = render({"kind": "bar", "title": "Sales", "labels": ["Q1", "Q2"], "series": [{"name": "2026",
                  "values": [4, 7]}]})
"""
from __future__ import annotations

import base64
import math
from xml.sax.saxutils import escape

KINDS = ("bar", "line", "pie")
WIDTH, HEIGHT = 720, 400
MAX_LABELS, MAX_SERIES = 60, 8
# Colours told apart in light and dark, and by people who see few colours (the Okabe-Ito set, without yellow).
PALETTE = ("#0072B2", "#E69F00", "#009E73", "#D55E00", "#CC79A7", "#56B4E9", "#882255", "#999933")
FONT = "system-ui, -apple-system, 'Segoe UI', Roboto, sans-serif"


class ChartError(ValueError):
    pass


def check(spec: dict) -> dict:
    """The chart, checked: kind, title, labels, series of numbers as long as the labels. Raises ChartError."""
    if not isinstance(spec, dict):
        raise ChartError("a chart is an object: kind, title, labels, series")
    kind = spec.get("kind") or "bar"
    if kind not in KINDS:
        raise ChartError(f"kind is one of {', '.join(KINDS)}")
    title = str(spec.get("title") or "").strip()[:200]
    labels = spec.get("labels")
    if not isinstance(labels, list) or not 1 <= len(labels) <= MAX_LABELS:
        raise ChartError(f"labels: 1 to {MAX_LABELS} names, one per bar, point or slice")
    labels = [str(x)[:80] for x in labels]
    series = spec.get("series")
    if not isinstance(series, list) or not 1 <= len(series) <= MAX_SERIES:
        raise ChartError(f"series: 1 to {MAX_SERIES} series, each with a name and values")
    out = []
    for i, s in enumerate(series):
        if not isinstance(s, dict) or not isinstance(s.get("values"), list):
            raise ChartError("each series is {name, values}")
        values = s["values"]
        if len(values) != len(labels):
            raise ChartError(f"series {i + 1} has {len(values)} values for {len(labels)} labels")
        nums = []
        for v in values:
            if isinstance(v, bool) or not isinstance(v, (int, float)) or not math.isfinite(v):
                raise ChartError("values are numbers")
            nums.append(float(v))
        out.append({"name": str(s.get("name") or f"Series {i + 1}")[:80], "values": nums})
    if kind == "pie":
        if len(out) != 1:
            raise ChartError("a pie chart has one series")
        if any(v < 0 for v in out[0]["values"]) or sum(out[0]["values"]) <= 0:
            raise ChartError("a pie chart's values are zero or more, and not all zero")
    return {"kind": kind, "title": title, "labels": labels, "series": out,
            "y_label": str(spec.get("y_label") or "").strip()[:80]}


def _num(v: float) -> str:
    if abs(v) >= 1e9:
        return f"{v / 1e9:.3g}B"
    if abs(v) >= 1e6:
        return f"{v / 1e6:.3g}M"
    if abs(v) >= 1e4:
        return f"{v / 1e3:.3g}k"
    return f"{v:.4g}"


def _ticks(lo: float, hi: float, n: int = 5) -> list[float]:
    if hi == lo:
        hi = lo + 1
    raw = (hi - lo) / n
    mag = 10 ** math.floor(math.log10(raw))
    step = next(m * mag for m in (1, 2, 2.5, 5, 10) if m * mag >= raw)
    start = math.floor(lo / step) * step
    out, v = [], start
    while v <= hi + step * 0.001:
        out.append(round(v, 10))
        v += step
    if out[-1] < hi:
        out.append(round(out[-1] + step, 10))
    return out


def _text(x: float, y: float, s: str, size: int = 12, anchor: str = "middle", weight: str = "normal",
          fill: str = "#333") -> str:
    return (f'<text x="{x:.1f}" y="{y:.1f}" font-size="{size}" text-anchor="{anchor}" font-weight="{weight}" '
            f'fill="{fill}">{escape(s)}</text>')


def render(spec: dict) -> str:
    c = check(spec)
    parts = [f'<svg xmlns="http://www.w3.org/2000/svg" width="{WIDTH}" height="{HEIGHT}" '
             f'viewBox="0 0 {WIDTH} {HEIGHT}" font-family="{escape(FONT)}" role="img">',
             f'<title>{escape(c["title"] or "Chart")}</title>',
             f'<rect width="{WIDTH}" height="{HEIGHT}" fill="#ffffff"/>']
    top = 44 if c["title"] else 16
    if c["title"]:
        parts.append(_text(WIDTH / 2, 28, c["title"], 16, weight="600", fill="#111"))
    legend = len(c["series"]) > 1 or c["kind"] == "pie"
    if c["kind"] == "pie":
        parts += _pie(c, top)
    else:
        parts += _axes(c, top, legend)
    parts.append("</svg>")
    return "".join(parts)


def _legend(names: list[str], x: float, y: float) -> list[str]:
    out = []
    for i, name in enumerate(names):
        yy = y + i * 20
        out.append(f'<rect x="{x:.1f}" y="{yy - 10:.1f}" width="12" height="12" rx="2" '
                   f'fill="{PALETTE[i % len(PALETTE)]}"/>')
        out.append(_text(x + 18, yy, name[:28], 12, anchor="start"))
    return out


def _axes(c: dict, top: float, legend: bool) -> list[str]:
    out = []
    left, right, bottom = 64, WIDTH - (150 if legend else 24), HEIGHT - 64
    values = [v for s in c["series"] for v in s["values"]]
    lo, hi = min(0.0, min(values)), max(0.0, max(values))
    ticks = _ticks(lo, hi)
    lo, hi = ticks[0], ticks[-1]

    def y(v: float) -> float:
        return bottom - (v - lo) / (hi - lo) * (bottom - top)

    for t in ticks:
        out.append(f'<line x1="{left}" x2="{right}" y1="{y(t):.1f}" y2="{y(t):.1f}" stroke="#e3e3e3"/>')
        out.append(_text(left - 8, y(t) + 4, _num(t), 11, anchor="end", fill="#555"))
    out.append(f'<line x1="{left}" x2="{right}" y1="{y(0):.1f}" y2="{y(0):.1f}" stroke="#888"/>')
    if c["y_label"]:
        out.append(f'<text transform="translate(16 {(top + bottom) / 2:.1f}) rotate(-90)" font-size="12" '
                   f'text-anchor="middle" fill="#555">{escape(c["y_label"])}</text>')
    n = len(c["labels"])
    band = (right - left) / n
    every = max(1, math.ceil(n / 12))  # at most about 12 labels under the axis
    for i, label in enumerate(c["labels"]):
        if i % every == 0:
            out.append(_text(left + band * (i + 0.5), bottom + 18, label[:14], 11, fill="#444"))
    k = len(c["series"])
    if c["kind"] == "bar":
        width = band * 0.8 / k
        for si, s in enumerate(c["series"]):
            colour = PALETTE[si % len(PALETTE)]
            for i, v in enumerate(s["values"]):
                x = left + band * i + band * 0.1 + width * si
                y0, y1 = sorted((y(0), y(v)))
                out.append(f'<rect x="{x:.1f}" y="{y0:.1f}" width="{max(width - 2, 1):.1f}" '
                           f'height="{max(y1 - y0, 0.5):.1f}" fill="{colour}"><title>{escape(s["name"])}, '
                           f'{escape(c["labels"][i])}: {_num(v)}</title></rect>')
    else:
        for si, s in enumerate(c["series"]):
            colour = PALETTE[si % len(PALETTE)]
            pts = [(left + band * (i + 0.5), y(v)) for i, v in enumerate(s["values"])]
            out.append(f'<polyline fill="none" stroke="{colour}" stroke-width="2.5" '
                       f'points="{" ".join(f"{px:.1f},{py:.1f}" for px, py in pts)}"/>')
            for (px, py), v, label in zip(pts, s["values"], c["labels"]):
                out.append(f'<circle cx="{px:.1f}" cy="{py:.1f}" r="3.5" fill="{colour}"><title>'
                           f'{escape(s["name"])}, {escape(label)}: {_num(v)}</title></circle>')
    if legend:
        out += _legend([s["name"] for s in c["series"]], right + 20, top + 14)
    return out


def _pie(c: dict, top: float) -> list[str]:
    out = []
    values = c["series"][0]["values"]
    total = sum(values)
    r = min((HEIGHT - top - 24) / 2, 150)
    cx, cy = 40 + r, top + (HEIGHT - top) / 2 - 6
    angle = -math.pi / 2
    for i, v in enumerate(values):
        if v <= 0:
            continue
        sweep = v / total * 2 * math.pi
        colour = PALETTE[i % len(PALETTE)]
        tip = f"<title>{escape(c['labels'][i])}: {_num(v)} ({v / total:.0%})</title>"
        if sweep >= 2 * math.pi - 1e-9:
            out.append(f'<circle cx="{cx:.1f}" cy="{cy:.1f}" r="{r:.1f}" fill="{colour}">{tip}</circle>')
        else:
            x1, y1 = cx + r * math.cos(angle), cy + r * math.sin(angle)
            x2, y2 = cx + r * math.cos(angle + sweep), cy + r * math.sin(angle + sweep)
            large = 1 if sweep > math.pi else 0
            out.append(f'<path d="M{cx:.1f},{cy:.1f} L{x1:.1f},{y1:.1f} A{r:.1f},{r:.1f} 0 {large} 1 '
                       f'{x2:.1f},{y2:.1f} Z" fill="{colour}" stroke="#fff" stroke-width="1.5">{tip}</path>')
        angle += sweep
    names = [f"{label} ({v / total:.0%})" for label, v in zip(c["labels"], values)]
    out += _legend(names[:16], cx + r + 40, top + 24)
    return out


def data_url(svg: str) -> str:
    return "data:image/svg+xml;base64," + base64.b64encode(svg.encode("utf-8")).decode("ascii")


def describe(spec: dict) -> str:
    """The chart in words, for its alt text and for a reader without pictures."""
    c = check(spec)
    what = {"bar": "Bar chart", "line": "Line chart", "pie": "Pie chart"}[c["kind"]]
    names = ", ".join(s["name"] for s in c["series"])
    return f"{what}{': ' + c['title'] if c['title'] else ''} ({names}; {len(c['labels'])} " \
           f"{'slices' if c['kind'] == 'pie' else 'points'})"

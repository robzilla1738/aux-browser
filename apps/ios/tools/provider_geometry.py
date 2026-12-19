"""Construct monochrome utility glyphs on the 24-point grid."""

from dataclasses import dataclass, field


def number(value):
    value = round(value, 6)
    text = f"{value:g}"
    return text.replace("0.", ".", 1) if 0 < abs(value) < 1 else text


@dataclass
class Outline:
    commands: list[str] = field(default_factory=list)

    def draw(self, verb, *coordinates):
        segment = verb
        for index, coordinate in enumerate(coordinates):
            part = number(coordinate)
            joined_decimals = part.startswith(".") and "." in number(coordinates[index - 1])
            if index and not part.startswith("-") and not joined_decimals:
                segment += " "
            segment += part
        self.commands.append(segment)
        return self

    def close(self):
        return self.draw("Z")

    def path(self):
        return "".join(self.commands)


def box(x, y, width, height):
    return Outline().draw("M", x, y).draw("h", width).draw("v", height).draw("h", -width).close().path()


def window(width=20, height=18, radius=2):
    left, top = (24 - width) / 2, (24 - height) / 2
    dx, dy = width - 2 * radius, height - 2 * radius
    outline = Outline().draw("M", left + radius, top)
    sides = (("h", dx), ("v", dy), ("H", left + radius), ("V", top + radius))
    corners = ((1, 1), (-1, 1), (-1, -1), (1, -1))
    for (verb, length), (x, y) in zip(sides, corners):
        outline.draw(verb, length).draw("a", radius, radius, 0, 0, 1, x * radius, y * radius)
    outline.close().draw("m", 0, radius).draw("v", dy).draw("h", dx).draw("V", top + radius)
    return outline.close().path()


def prompt(tip, span, half_stroke):
    y = 12
    x = tip - span
    edge = 2 * half_stroke
    return (
        Outline().draw("M", x - half_stroke, y - span + half_stroke)
        .draw("l", edge, -edge)
        .draw("L", tip + edge, y)
        .draw("l", -span - half_stroke, span + half_stroke, -edge, -edge)
        .draw("L", tip - edge, y).close().path()
    )


def brackets(inset, span, half_stroke):
    y = 12
    tip = inset
    shoulder = tip + span
    edge = 2 * half_stroke
    short, long = span - half_stroke, span + half_stroke
    left = (
        Outline().draw("M", shoulder - half_stroke, y - long)
        .draw("l", edge, edge).draw("L", tip + edge, y)
        .draw("l", short, short, -edge, edge)
        .draw("L", tip - edge, y).close().path()
    )
    right = (
        Outline().draw("M", 24 - shoulder + half_stroke, y - long)
        .draw("l", long, long, -long, long, -edge, -edge, short, -short, -short, -short)
        .close().path()
    )
    return left, right


def slash(run, rise, dx, dy):
    x, y = (24 + run - dx) / 2, (24 - rise - dy) / 2
    return Outline().draw("M", x, y).draw("l", dx, dy, -run, rise, -dx, -dy).close().path()


def utility_glyphs():
    open_tag, close_tag = brackets(4, 5, 0.7)
    return {
        "terminal": [(window(), True), (prompt(11, 4, 0.7), False), (box(13, 15, 5, 2), False)],
        "api": [(open_tag, False), (close_tag, False), (slash(4.1, 15, 1.9, 0.6), False)],
    }

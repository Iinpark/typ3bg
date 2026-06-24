#!/usr/bin/env python3
"""Генерирует иконки расширения (16/48/128 px) без внешних зависимостей.

Иконка: красный круг + белое кольцо + белая точка по центру — символ
«фокуса». Сглаживание через суперсэмплинг 4x.
"""
import math
import struct
import zlib

RED = (255, 0, 51)
WHITE = (255, 255, 255)
SS = 4  # коэффициент суперсэмплинга


def sample(x, y, size):
    """Цвет (r, g, b, a) точки (x, y) в иконке размера size."""
    cx = cy = size / 2.0
    dx, dy = x - cx, y - cy
    dist = math.hypot(dx, dy)

    disc = size / 2.0 - size * 0.04      # внешний красный круг
    ring_out = disc * 0.66               # белое кольцо
    ring_in = disc * 0.44
    dot = disc * 0.18                    # белая точка по центру

    if dist <= dot:
        return (*WHITE, 255)
    if ring_in <= dist <= ring_out:
        return (*WHITE, 255)
    if dist <= disc:
        return (*RED, 255)
    return (0, 0, 0, 0)


def render(size):
    pixels = bytearray()
    for y in range(size):
        for x in range(size):
            r = g = b = a = 0
            for sy in range(SS):
                for sx in range(SS):
                    px = x + (sx + 0.5) / SS
                    py = y + (sy + 0.5) / SS
                    cr, cg, cb, ca = sample(px, py, size)
                    # премультипликация альфы для корректного сглаживания краёв
                    r += cr * ca
                    g += cg * ca
                    b += cb * ca
                    a += ca
            n = SS * SS
            if a == 0:
                pixels += bytes((0, 0, 0, 0))
            else:
                pixels += bytes((
                    round(r / a),
                    round(g / a),
                    round(b / a),
                    round(a / n),
                ))
    return bytes(pixels)


def write_png(path, size, rgba):
    def chunk(typ, data):
        return (struct.pack('>I', len(data)) + typ + data +
                struct.pack('>I', zlib.crc32(typ + data) & 0xffffffff))

    raw = bytearray()
    for y in range(size):
        raw.append(0)  # filter type 0 для каждой строки
        raw += rgba[y * size * 4:(y + 1) * size * 4]

    with open(path, 'wb') as f:
        f.write(b'\x89PNG\r\n\x1a\n')
        f.write(chunk(b'IHDR', struct.pack('>IIBBBBB', size, size, 8, 6, 0, 0, 0)))
        f.write(chunk(b'IDAT', zlib.compress(bytes(raw), 9)))
        f.write(chunk(b'IEND', b''))


if __name__ == '__main__':
    import os
    here = os.path.join(os.path.dirname(os.path.abspath(__file__)), 'icons')
    os.makedirs(here, exist_ok=True)
    for s in (16, 48, 128):
        write_png(os.path.join(here, f'icon{s}.png'), s, render(s))
        print(f'icons/icon{s}.png')

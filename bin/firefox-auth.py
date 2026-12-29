"""One-shot X11 helper for the configured Firefox display. Never persist screenshots."""
import csv
import io
import os
import re
import subprocess
import sys
from PIL import ImageGrab


def xdo(*args):
    return subprocess.check_output(['xdotool', *args], text=True).strip()


def active():
    window = xdo('getactivewindow')
    pid = xdo('getwindowpid', window)
    if os.path.basename(os.readlink('/proc/' + pid + '/exe')) != 'firefox':
        return None
    if not re.search(r'Figma.*Mozilla Firefox$', xdo('getwindowname', window)):
        return None
    return window


def words(image, scale=1, mode=11):
    data = io.BytesIO()
    image.resize((image.width * scale, image.height * scale)).save(data, 'PNG')
    result = subprocess.run(['tesseract', 'stdin', 'stdout', '--psm', str(mode), 'tsv'],
                            env={**os.environ, 'OMP_THREAD_LIMIT': '1'}, input=data.getvalue(), capture_output=True, check=True, timeout=8)
    return [r for r in csv.DictReader(io.StringIO(result.stdout.decode()), delimiter='\t')
            if r['text'] and r['text'].strip()]


def label(rows):
    return ' '.join(r['text'] for r in rows).lower()


def center(row):
    return tuple(int(row[k]) + int(row[w]) // 2 for k, w in [('left', 'width'), ('top', 'height')])


def main(stage, email, box):
    window = active()
    if not window:
        return
    screen = ImageGrab.grab()
    bounds = tuple(map(int, box.split(',')))
    if stage == 'account':
        address = label(words(screen.crop(bounds), 3, 7))
        if not address.startswith('www.figma.com/app_auth/'):
            return
        rows = words(screen.crop((0, 0, screen.width, 600)))
        if 'choose account to add to the figma desktop app' not in label(rows):
            return
        matches = [r for r in rows if r['text'].lower() == email.lower()]
        if len(matches) != 1:
            return
        x, y = center(matches[0])
    elif stage == 'confirm':
        left = screen.width // 2 - 220
        rows = words(screen.crop((left, 115, left+440, 305)), 2, 6)
        text = label(rows)
        if not ('open the figma link with system handler' in text and 'https://www.figma.com to open figma links' in text):
            return
        buttons = screen.crop((left+235, 265, left+425, 295))
        if 'open link' not in label(words(buttons, 3, 7)):
            return
        x, y = left+380, 280
    else:
        return
    # Discard the result if the foreground window or target changed during OCR.
    rect = (x-32, y-10, x+32, y+10)
    if active() == window and screen.crop(rect).tobytes() == ImageGrab.grab().crop(rect).tobytes():
        xdo('mousemove', str(x), str(y), 'click', '1')
        print(stage)


if __name__ == '__main__':
    main(*sys.argv[1:])

"""Exercise the packaged Mac game with the same wire format as Stint."""
import fcntl
import mmap
import math
from pathlib import Path
import plistlib
import struct
import subprocess
import sys
import tempfile
import time

WIDTH, HEIGHT = 1600, 900
ASSETS_ROOT = Path(__file__).resolve().parents[2] / 'Assets'


def state(road, sequence, station):
    def at(index):
        x, z, xx, zz, y = road[index % len(road)]
        return ((x+xx)/2, y+.02, (z+zz)/2)

    x,y,z = at(station)
    a,b,c = at(station+5)
    yaw = math.atan2(a-x, z-c)
    # Hold the camera and car fixed near the right rear. Only roll changes.
    # A second, distant camera also checks that the driver bridge responds.
    driver = int.from_bytes(b'NOR','big')
    def relative(right, back, height):
        return (x + right*math.cos(yaw) - back*math.sin(yaw), y + height,
                z + right*math.sin(yaw) + back*math.cos(yaw))

    camera, fov = 0, 62
    if sequence < 3:
        eye = relative(2.1,2.1,.58)
        target = relative(.773,1.714,.359)
    elif sequence == 3:
        camera = 3
        eye = x,y+100,z
        target = a,b+.5,c
    else:
        # Same pose for the stock mesh, fitted fairing, then an open shutter.
        eye = relative(0,-.12,1.17)
        target = relative(0,-12,-.07)
        camera, fov = (1 if sequence >= 5 else 0), 93
    packet = bytearray(4096)
    struct.pack_into('<4I7fII8f',packet,0,0x53544e32,sequence,1,1,
                     *eye,*target,fov,driver | (camera<<24),driver,x,y,z,yaw,0,
                     .83 if sequence == 2 else 0,0,0)
    if sequence in (6, 8, 9):
        struct.pack_into('<4f',packet,3988,0,6.1,69.2,0)
    if sequence >= 7:
        # Hold the adjacent car's pose fixed. Change just its velocity to
        # distinguish relative motion from the motion of static scenery.
        struct.pack_into('<I',packet,8,2)
        struct.pack_into('<f',packet,80,86)
        struct.pack_into('<I8f',packet,84,int.from_bytes(b'RUS','big'),
                         *relative(-2.7,-5.6,0),yaw,0,0,0,25 if sequence == 9 else 86)
    if sequence == 10:
        struct.pack_into('<I',packet,12,0)
    return packet


def patch(video, x, y, width, height):
    """Green channel at a fixed screen location in the 1600 x 900 cook."""
    rows = []
    for row in range(y, y+height, 2):
        offset = 17 + (row*WIDTH+x)*4
        rows.append(video[offset:offset+width*4:8])
    return b''.join(rows)


def delta(a, b):
    return sum(abs(x-y) for x,y in zip(a,b))/len(a)


def check(app, circuit='miami'):
    stem = circuit.capitalize()
    map_path = f'/Game/Maps/L_{stem}GP'
    contents = app / 'Contents'
    with (contents/'Info.plist').open('rb') as f:
        game = contents/'MacOS'/plistlib.load(f)['CFBundleExecutable']
    road = list(struct.iter_unpack('<5f', (ASSETS_ROOT / circuit / f'{stem}Road.bin').read_bytes()))
    onboard_station = 1982 if circuit == 'miami' else 20
    with tempfile.TemporaryDirectory(prefix='Stint-') as temp:
        root = Path(temp)
        with (root/'state').open('w+b') as control, (root/'video').open('w+b') as output:
            control.write(state(road,1,10))
            control.truncate(4096)
            control.flush()
            output.truncate(16+4*WIDTH*HEIGHT)
            with mmap.mmap(output.fileno(),0) as video:
                with (root/'state').open('r+b') as reader, (root/'video').open('r+b') as writer:
                    child = subprocess.Popen([str(game), '-RenderOffscreen','-Windowed','-ForceRes','-NoSplash',
                                              '-NoSound','-NoTextureStreaming','-Unattended',f'-ResX={WIDTH}',f'-ResY={HEIGHT}',
                                              '-StintBridge', f'-StintMap={map_path}'], stdin=reader, stdout=writer)
                try:
                    start = time.monotonic()
                    last, switch, first, sequence = 0, 0, None, 1
                    while time.monotonic()-start < 100:
                        if child.poll() is not None:
                            raise RuntimeError(f'Unreal game exited during the camera check ({child.returncode})')
                        time.sleep(.05)
                        fcntl.flock(output,fcntl.LOCK_SH)
                        try:
                            magic,index,w,h = struct.unpack_from('<4I',video)
                            if not index or index == last:
                                continue
                            if (magic,w,h) != (0x53545631,WIDTH,HEIGHT):
                                raise ValueError('Invalid Unreal frame header')
                            last = index
                            pixels = video[17::4*137]  # sample the green channel across scanlines
                            if sequence >= 4 and index-switch >= 24:
                                halo = patch(video, 790, 590, 20, 85)
                                signs = patch(video, 1150, 356, 410, 114)
                                neighbour = patch(video, 245, 405, 260, 113)
                        finally:
                            fcntl.flock(output,fcntl.LOCK_UN)
                        if max(pixels)-min(pixels) < 40 or index-switch < (24 if sequence >= 4 else 15):
                            continue
                        if sequence > 1:
                            difference = delta(pixels, first)
                            if sequence == 2 and difference < 2:
                                raise RuntimeError(f'Wheel did not rotate (pixel delta {difference:.2f})')
                            if sequence == 3 and difference < 12:
                                raise RuntimeError('Camera did not move')
                        if sequence == 5 and delta(halo, last_halo) < 10:
                            raise RuntimeError('Onboard fairing did not appear')
                        if sequence == 6:
                            road_change = delta(signs, last_signs)
                            car_change = delta(halo, last_halo)
                            if road_change < 3 or car_change >= road_change:
                                raise RuntimeError(f'Shutter contrast failed: signs {road_change:.2f}, halo {car_change:.2f}')
                        if sequence == 7:
                            adjacent = neighbour
                            daylight = pixels
                        if sequence == 8:
                            matched = delta(adjacent, neighbour)
                        if sequence == 9:
                            passing = delta(adjacent, neighbour)
                            if passing < 2 or matched >= passing * .7:
                                raise RuntimeError(f'Relative blur failed: matched {matched:.2f}, passing {passing:.2f}')
                        if sequence == 10:
                            if delta(daylight, pixels) < 10:
                                raise RuntimeError('Day and night lighting are too similar')
                            print(f'Unreal [{circuit}] verified wheel rotation, cameras, fairing, relative blur and lighting at {w}x{h}.')
                            return
                        if sequence >= 4:
                            last_halo, last_signs = halo, signs
                        first = pixels
                        switch = index
                        sequence += 1
                        fcntl.flock(control,fcntl.LOCK_EX)
                        control.seek(0)
                        station = 10 if sequence == 2 else len(road)//2 if sequence == 3 else onboard_station
                        control.write(state(road,sequence,station))
                        control.flush()
                        fcntl.flock(control,fcntl.LOCK_UN)
                    raise TimeoutError(f'Unreal [{circuit}] failed the camera check. Last frame {last}')
                finally:
                    if child.poll() is None:
                        child.terminate()
                        try:
                            child.wait(timeout=8)
                        except subprocess.TimeoutExpired:
                            child.kill()
                            child.wait()


if __name__ == '__main__':
    circuit = sys.argv[2] if len(sys.argv) > 2 else 'miami'
    check(Path(sys.argv[1]).resolve(), circuit)

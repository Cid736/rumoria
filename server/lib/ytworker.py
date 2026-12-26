# The phone's yt-dlp, ready before it's needed (see ytwarm.js). yt-dlp there is
# a zip of Python source, which Python compiles again on every run. This:
#  1. unpacks it once per version, so Python keeps it compiled;
#  2. loads it, and waits for one line on stdin: the arguments (a JSON list);
#  3. runs it with them, exactly like the command line, and ends.
# Exit code 97: it couldn't get that far (the caller runs the zip as always).
#   python ytworker.py <the yt-dlp zip> <folder for the unpacked ones> <version stamp>
import json
import os
import shutil
import sys
import time
import zipfile

NOT_READY = 97


def unpacked(source, base, stamp):
    code = os.path.join(base, stamp)
    if not os.path.isfile(os.path.join(code, 'yt_dlp', '__init__.py')):
        tmp = os.path.join(base, 'tmp-%d' % os.getpid())
        shutil.rmtree(tmp, ignore_errors=True)
        with zipfile.ZipFile(source) as z:
            z.extractall(tmp)
        try:
            os.rename(tmp, code)
        except OSError:  # another one was quicker
            shutil.rmtree(tmp, ignore_errors=True)
    for name in os.listdir(base):  # older versions, and leftovers of an interrupted one
        old = os.path.join(base, name)
        try:
            if name != stamp and time.time() - os.path.getmtime(old) > 600:
                shutil.rmtree(old, ignore_errors=True)
        except OSError:
            pass
    return code


try:
    source, base, stamp = sys.argv[1:4]
    os.makedirs(base, exist_ok=True)
    sys.path[0] = unpacked(source, base, stamp)
    import yt_dlp
    try:
        import yt_dlp.extractor.youtube  # noqa: F401  (the slowest part, otherwise loaded later)
    except ImportError:
        pass
    line = sys.stdin.buffer.readline()  # UTF-8 whatever the system's encoding is
    if not line:  # Rumoria closed, or doesn't need it any more
        os._exit(0)
    args = json.loads(line)
except Exception as e:  # noqa: BLE001
    sys.stderr.write('ytworker: %r\n' % (e,))
    sys.exit(NOT_READY)

sys.argv = [source, *args]
yt_dlp.main(args)

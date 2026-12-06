"""Check each running web application serves a browser-sized ICO at its conventional URL."""
from struct import unpack_from
from urllib.parse import urlparse
from urllib.request import urlopen
import sys


def check_icon(origin):
    assert urlparse(origin).hostname in ('localhost', '127.0.0.1', '::1')
    url = origin.rstrip('/') + '/favicon.ico'
    with urlopen(url, timeout=45) as response:
        assert response.status == 200 and response.geturl() == url, url
        assert response.headers.get_content_type() in ('image/x-icon', 'image/vnd.microsoft.icon'), url
        data = response.read()
    reserved, icon_type, count = unpack_from('<HHH', data)
    assert (reserved, icon_type) == (0, 1) and count > 0, url
    sizes = set()
    for n in range(count):
        width, height, _, _, _, _, length, offset = unpack_from('<BBBBHHII', data, 6 + 16*n)
        assert length and offset >= 6 + 16*count and offset + length <= len(data), url
        if width == height:
            sizes.add(width or 256)
    assert {16, 32}.issubset(sizes), url
    print('Verified browser icon at ' + url)


if __name__ == '__main__':
    for origin in sys.argv[1:]:
        check_icon(origin)

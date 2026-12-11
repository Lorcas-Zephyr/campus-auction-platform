"""Render Caddy for the configured public origin, including public IP ACME TLS."""
import ipaddress
import os
from urllib.parse import urlsplit

origin = os.environ['PUBLIC_URL']
url = urlsplit(origin)
if url.scheme not in {'http', 'https'} or not url.hostname or url.username or url.password or url.path not in {'', '/'} or url.query or url.fragment:
    raise SystemExit('Invalid PUBLIC_URL origin')
tls = ''
global_options = ''
try:
    ipaddress.ip_address(url.hostname)
    is_ip = True
except ValueError:
    is_ip = False
if is_ip and url.scheme == 'https':
    # Public IPv4 is NATed to a private interface on Flexus. IP clients omit SNI,
    # so select the public certificate rather than the private socket address.
    global_options = f'{{\n  default_sni {url.hostname}\n}}\n'
    # Caddy >=2.10 and Let's Encrypt shortlived profile support IP certificates.
    tls = '''  tls {
    issuer acme {
      dir https://acme-v02.api.letsencrypt.org/directory
      profile shortlived
    }
  }
'''
print(f'''{global_options}{origin} {{
{tls}  encode zstd gzip
  request_body {{
    max_size 11MB
  }}
  reverse_proxy 127.0.0.1:3000
}}''')

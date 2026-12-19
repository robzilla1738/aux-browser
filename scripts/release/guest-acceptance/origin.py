#!/usr/bin/env python3
"""Inside a disposable guest only: answer a release origin's HTTPS from a folder, as that origin serves it.

    origin.py --root SITE --cert LEAF.pem --key LEAF.key --log requests.log [--port 443] [--dns-name HOST]

guest_acceptance.py starts this in the guest as root, with a certificate for the run from the guest's own acceptance
CA, after pointing the origin's name at the guest. It answers HTTPS on both loopback addresses, 127.0.0.1 and ::1,
and with --dns-name also DNS for that name on 127.0.0.1:53, where the guest's scoped resolver (/etc/resolver/HOST)
sends every query for it: A and AAAA are the loopback addresses and every other type is empty. /etc/hosts alone is
not enough: it overrides only A and AAAA, and NSURLSession, which Sparkle uses, can still reach the real origin
through other records, such as an HTTPS record's address hints. Each request is appended to --log as
`METHOD PATH STATUS`. Python 3.9 (the guest's /usr/bin/python3), standard library only.
"""
import argparse
import http.server
import socket
import ssl
import struct
import threading
from functools import partial

A, AAAA = 1, 28
LOOPBACK = {A: socket.inet_pton(socket.AF_INET, '127.0.0.1'), AAAA: socket.inet_pton(socket.AF_INET6, '::1')}


def dns_answer(query, name):
    """The reply to one DNS query: loopback for A and AAAA of `name` and its subdomains, no records for any other
    type, REFUSED for any other name. None for a packet that isn't a single-question query."""
    if len(query) < 12 or query[2] & 0x80 or struct.unpack('>H', query[4:6])[0] != 1:
        return None
    labels, at = [], 12
    while at < len(query) and query[at]:
        if query[at] & 0xC0:
            return None
        labels.append(query[at + 1:at + 1 + query[at]].decode('ascii', 'replace').lower())
        at += 1 + query[at]
    if at + 5 > len(query):
        return None
    question = query[12:at + 5]
    qtype = struct.unpack('>H', query[at + 1:at + 3])[0]
    asked = '.'.join(labels)
    ours = asked == name or asked.endswith('.' + name)
    rdata = LOOPBACK.get(qtype)
    answers = [struct.pack('>HHHIH', 0xC00C, qtype, 1, 1, len(rdata)) + rdata] if ours and rdata else []
    # A response, authoritative, recursion desired echoed, REFUSED when the name isn't ours.
    flags = 0x8400 | (query[2] & 0x01) << 8 | (0 if ours else 5)
    return query[:2] + struct.pack('>HHHHH', flags, 1, len(answers), 0, 0) + question + b''.join(answers)


def serve_dns(name):
    sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    sock.bind(('127.0.0.1', 53))
    while True:
        query, peer = sock.recvfrom(512)
        reply = dns_answer(query, name)
        if reply:
            sock.sendto(reply, peer)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--root', required=True)
    parser.add_argument('--cert', required=True)
    parser.add_argument('--key', required=True)
    parser.add_argument('--log', required=True)
    parser.add_argument('--port', type=int, default=443)
    parser.add_argument('--dns-name', help='also answer DNS for this name on 127.0.0.1:53')
    args = parser.parse_args()
    if args.dns_name:
        threading.Thread(target=serve_dns, args=(args.dns_name.lower(),), daemon=True).start()

    class Handler(http.server.SimpleHTTPRequestHandler):
        def log_message(self, format, *values):
            with open(args.log, 'a') as log:
                log.write(f'{self.command} {self.path} {values[1] if len(values) > 1 else ""}\n')

    class Server6(http.server.ThreadingHTTPServer):
        address_family = socket.AF_INET6

    context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    context.load_cert_chain(args.cert, args.key)
    servers = [kind((address, args.port), partial(Handler, directory=args.root))
               for kind, address in ((http.server.ThreadingHTTPServer, '127.0.0.1'), (Server6, '::1'))]
    for server in servers:
        server.socket = context.wrap_socket(server.socket, server_side=True)
    threading.Thread(target=servers[1].serve_forever, daemon=True).start()
    servers[0].serve_forever()


if __name__ == '__main__':
    main()

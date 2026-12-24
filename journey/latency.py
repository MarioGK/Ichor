"""Delay real local requests and count what they carry. Never log URLs, bodies, headers or credentials."""
import http.client
import http.server
import json
import os
import sys
import threading
import time


class Relay(http.server.BaseHTTPRequestHandler):
    protocol_version = 'HTTP/1.1'
    lock = threading.Lock()
    active = 0
    token_sent = None
    token_body = None

    def log_message(self, *args):
        pass

    def forward(self):
        if self.path == '/ready':
            print('connection', self.client_address[1], flush=True)
        data = self.rfile.read(int(self.headers.get('Content-Length', 0)))
        token = self.path == '/oauth/token'
        upstream = http.client.HTTPConnection('127.0.0.1', int(sys.argv[3 if token else 2]), timeout=30)
        with Relay.lock:
            Relay.active += 1
            if token:
                now = time.monotonic_ns()
                if Relay.token_sent is not None:
                    print('retry', (now - Relay.token_sent) // 1_000_000, int(data == Relay.token_body), flush=True)
                Relay.token_sent, Relay.token_body = now, data
            if self.path.endswith('/query'):
                print('query', Relay.active, int(bool(self.headers.get('X-TerraScale-Bookmark'))), flush=True)
        try:
            time.sleep(.030)
            headers = {k: v for k, v in self.headers.items() if k.lower() not in ('host', 'connection')}
            upstream.request(self.command, self.path, data, headers)
            answer = upstream.getresponse()
            body = answer.read()
            self.count(data, body, answer.status)
            # A connection that ends in the middle, once, when the step asks for it.
            if '/export' in self.path and answer.status == 200 and os.path.exists('cut'):
                os.remove('cut')
                lines = body.splitlines(keepends=True)
                self.send_response_only(200)
                self.send_header('Connection', 'close')
                self.end_headers()
                self.wfile.write(b''.join(lines[:len(lines) // 2]))
                self.close_connection = True
                return
            self.send_response_only(answer.status)
            for key, value in answer.getheaders():
                if key.lower() not in ('content-length', 'transfer-encoding', 'connection'):
                    self.send_header(key, value)
            self.send_header('Content-Length', str(len(body)))
            self.end_headers()
            self.wfile.write(body)
        finally:
            upstream.close()
            with Relay.lock:
                Relay.active -= 1

    def count(self, data, body, status):
        path = self.path.split('?')[0]
        if path.endswith('/query') and status == 200:
            print('rows', len(json.loads(body)['items']), flush=True)
        elif path.endswith('/export') and status == 200:
            end = json.loads(body.splitlines()[-1])
            print('export', end['documents'], int('nextCursor' in end), int(bool(self.headers.get('X-TerraScale-Bookmark'))), flush=True)
        elif path.endswith('/transactions'):
            ops = [op['op'] for op in json.loads(data)['operations']]
            print('send', len(data), len(ops) - ops.count('Delete'), ops.count('Delete'), status, flush=True)
        elif path.endswith('/collections/bulk/create'):
            print('collections', len(json.loads(data)['collections']), status, flush=True)
        elif self.command == 'DELETE' or (self.command == 'POST' and path.endswith('/collections')):
            print('alone', self.command, flush=True)

    do_GET = do_POST = do_DELETE = forward


class Server(http.server.ThreadingHTTPServer):
    request_queue_size = 32


Server(('127.0.0.1', int(sys.argv[1])), Relay).serve_forever()

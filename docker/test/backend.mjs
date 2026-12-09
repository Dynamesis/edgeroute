// Backend used by scripts/docker-check.mts: echoes the request, streams, greets over WebSocket, and stands in for an
// OpenTelemetry collector.
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';

let otlp = null; // the last metrics export received

const server = createServer((req, res) => {
  if (req.method === 'POST' && req.url === '/v1/metrics') {
    let body = '';
    req.on('data', chunk => (body += chunk));
    req.on('end', () => {
      otlp = { authorization: req.headers.authorization, body: JSON.parse(body) };
      res.writeHead(200, { 'Content-Type': 'application/json' }).end('{}');
    });
    return;
  }
  if (req.url === '/otlp') {
    res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(otlp));
    return;
  }
  if (req.url?.endsWith('/stream')) {
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    let n = 0;
    const send = () => {
      res.write(`chunk ${++n}\n`);
      if (n === 3) res.end();
      else setTimeout(send, 500);
    };
    send();
    return;
  }
  const body = JSON.stringify({ method: req.method, url: req.url, headers: req.headers });
  res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) });
  res.end(body);
});

server.on('upgrade', (req, socket) => {
  const accept = createHash('sha1').update(`${req.headers['sec-websocket-key']}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
  socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
  socket.write(Buffer.from([0x81, 5, ...Buffer.from('hello')])); // one unmasked text frame
  socket.on('data', frame => {
    if ((frame[0] & 0x0f) === 8) socket.end(Buffer.from([0x88, 0])); // answer a close frame
  });
  socket.on('error', () => socket.destroy());
});

server.listen(8080);

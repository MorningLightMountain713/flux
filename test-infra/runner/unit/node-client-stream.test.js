import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { nodeClient } from '../framework/node-client.js';

// A stream that sends two events in one write: the second is already queued when
// the client acts on the first.
function twoEventServer() {
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
    res.write('id: 1\nevent: block:processed\ndata: {"height":1}\n\nid: 2\nevent: block:processed\ndata: {"height":2}\n\n');
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve(server));
  });
}

test('a disconnected stream adds nothing to the event buffer, though an event was queued on it', async () => {
  const server = await twoEventServer();
  const client = nodeClient(0);
  try {
    await client.followTo('127.0.0.1', server.address().port);
    const first = new Promise((resolve) => {
      client.subscribe('block:processed', (entry) => {
        if (entry.id === 1) {
          client.disconnectEventStream();
          resolve();
        }
      });
    });
    await client.connectEventStream(5000);
    await first;
    await new Promise((resolve) => { setTimeout(resolve, 200); });
    assert.deepEqual(client.getEventBuffer(), []);
  } finally {
    client.disconnectEventStream();
    server.closeAllConnections();
    server.close();
  }
});

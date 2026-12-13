import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import http from 'node:http';

import { createConfig } from '../src/config.js';
import { DashboardBridge, RtmpServer } from '../src/rtmp/server.js';

const settle = (ms = 45) => new Promise((resolve) => setTimeout(resolve, ms));

function session(id, ip) {
  return { id, ip: `${ip}:5555`, streamPath: '/live/stream', broadcast: {} };
}

async function harness({ bridge: givenBridge, logger, rtmp, metrics } = {}) {
  const posts = [];
  const bridge = givenBridge ?? {
    post(path, payload) {
      posts.push({ path, payload });
      return Promise.resolve(200);
    },
    close() {},
  };
  const config = createConfig({
    dashboard: { heartbeatMs: 60_000, connectionDebounceMs: 20 },
    metrics: { intervalMs: 60_000, ...metrics },
    rtmp: { port: 19_355, ...rtmp },
  });
  const nms = new EventEmitter();
  nms.run = () => {};
  const server = new RtmpServer({ config, bridge, logger, nmsFactory: () => nms });
  await server.start();
  return { nms, posts };
}

const statePatches = (posts) =>
  posts.filter(({ path }) => path === '/api/state').map(({ payload }) => payload);

const activityMessages = (posts) =>
  posts.filter(({ path }) => path === '/api/activity').map(({ payload }) => payload.message);

test('donePlay conserva el estado conectado cuando quedan otros reproductores', async () => {
  const { nms, posts } = await harness();

  nms.emit('postPlay', session('s1', '192.168.1.11'));
  nms.emit('postPlay', session('s2', '192.168.1.12'));
  await settle();
  posts.length = 0;

  nms.emit('donePlay', session('s1', '192.168.1.11'));

  const patch = statePatches(posts).at(-1);
  assert.equal(patch.obsConnected, true);
  assert.equal(patch.players, 1);
  assert.equal(patch.obsIP, '192.168.1.12');
});

test('un segundo postPublish no reemplaza al publicador activo', async () => {
  const { nms, posts } = await harness();

  nms.emit('postPublish', session('a', '192.168.1.10'));
  await settle();
  nms.emit('postPublish', session('b', '192.168.1.11'));
  await settle();

  const cameras = statePatches(posts).filter((patch) => patch.cameraIP);
  assert.equal(cameras.at(-1).cameraIP, '192.168.1.10');
});

test('donePublish de una sesión ajena no desconecta al publicador activo', async () => {
  const { nms, posts } = await harness();

  nms.emit('postPublish', session('a', '192.168.1.10'));
  await settle();
  posts.length = 0;

  nms.emit('donePublish', session('b', '192.168.1.99'));
  await settle();

  assert.equal(statePatches(posts).length, 0);
  assert.equal(activityMessages(posts).some((message) => message.includes('desconectada')), false);
});

test('donePlay de una sesión desconocida no desconecta a los reproductores activos', async () => {
  const { nms, posts } = await harness();

  nms.emit('postPlay', session('s1', '192.168.1.11'));
  await settle();
  posts.length = 0;

  nms.emit('donePlay', session('s2', '192.168.1.99'));
  await settle();

  assert.equal(statePatches(posts).length, 0);
  assert.equal(activityMessages(posts).some((message) => message.includes('OBS desconectado')), false);
});

test('una sesión efímera no genera actividad de conexión ni de desconexión', async () => {
  const { nms, posts } = await harness();

  nms.emit('postPlay', session('s1', '127.0.0.1'));
  await new Promise((resolve) => setTimeout(resolve, 5));
  nms.emit('donePlay', session('s1', '127.0.0.1'));
  await settle();

  assert.deepEqual(activityMessages(posts).filter((message) => message.includes('OBS')), []);
});

test('la actividad de conexión se publica solo después del periodo de gracia', async () => {
  const { nms, posts } = await harness();

  nms.emit('postPlay', session('s1', '192.168.1.11'));
  assert.deepEqual(activityMessages(posts), []);

  await settle();
  assert.ok(activityMessages(posts).some((message) => message.includes('OBS conectado')));
});

test('un publicador sin datos se cierra para liberar el streamPath', async () => {
  let destroyed = 0;
  const publisher = session('a', '192.168.1.10');
  publisher.inBytes = 1000;
  publisher.socket = { destroy() { destroyed += 1; } };
  const { nms } = await harness({ rtmp: { stallTimeoutMs: 30 }, metrics: { intervalMs: 10 } });

  nms.emit('postPublish', publisher);
  await settle(120);

  assert.equal(destroyed, 1);
});

test('los POST al panel se aplican en el orden en que se generan', async () => {
  const arrivals = [];
  const receiver = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      const { label } = JSON.parse(body);
      setTimeout(() => {
        arrivals.push(label);
        res.writeHead(200);
        res.end('ok');
      }, label === 'primero' ? 60 : 5);
    });
  });
  await new Promise((resolve) => receiver.listen(0, '127.0.0.1', resolve));
  const bridge = new DashboardBridge({
    url: `http://127.0.0.1:${receiver.address().port}`,
    logger: { success() {}, warn() {} },
  });

  await Promise.all([
    bridge.post('/api/state', { label: 'primero' }),
    bridge.post('/api/state', { label: 'segundo' }),
  ]);
  bridge.close();
  await new Promise((resolve) => receiver.close(resolve));

  assert.deepEqual(arrivals, ['primero', 'segundo']);
});

test('normaliza direcciones IPv4 mapeadas en IPv6', async () => {
  const { nms, posts } = await harness();

  nms.emit('postPlay', session('s1', '::ffff:192.168.40.4'));
  await settle();

  assert.equal(statePatches(posts).at(-1).obsIP, '192.168.40.4');
});

test('avisa cuando no puede aplicar TCP_NODELAY', async () => {
  const warnings = [];
  const logger = {
    debug() {}, info() {}, success() {}, error() {},
    warn(message) { warnings.push(message); },
  };

  await harness({ logger });

  assert.ok(warnings.some((message) => message.includes('TCP_NODELAY')));
});

test('registra los intentos de publicación que mueren antes del gracia', async () => {
  const info = [];
  const logger = {
    debug() {}, success() {}, warn() {}, error() {},
    info(message) { info.push(message); },
  };
  const { nms } = await harness({ logger });
  const publisher = session('a', '192.168.40.4');
  publisher.createTime = Date.now();

  nms.emit('postPublish', publisher);
  nms.emit('donePublish', publisher);

  assert.ok(info.some((message) => message.includes('efímero') && message.includes('192.168.40.4')));
});

test('el estado no destella con publicaciones efímeras pero sí anuncia las estables', async () => {
  const { nms, posts } = await harness();
  const short = session('a', '192.168.40.4');

  nms.emit('postPublish', short);
  assert.equal(statePatches(posts).at(-1).status, 'waiting_camera');
  nms.emit('donePublish', short);
  await settle();
  assert.equal(statePatches(posts).some((patch) => patch.status === 'camera_only'), false);

  nms.emit('postPublish', session('b', '192.168.40.5'));
  await settle();
  assert.equal(statePatches(posts).at(-1).status, 'camera_only');
});

test('aprende el SPS/PPS del stream y lo reutiliza si el sequence header sale vacío', async () => {
  const sps = Buffer.from('67640028ac1ad40f0044fcb35010101078442350', 'hex');
  const pps = Buffer.from('68ea43cb', 'hex');
  const record = Buffer.concat([
    Buffer.from([0x01, sps[1], sps[2], sps[3], 0xff, 0xe1]),
    Buffer.from([0, sps.length]), sps,
    Buffer.from([0x01, 0, pps.length]), pps,
  ]);
  const validData = Buffer.concat([Buffer.from([0x17, 0, 0, 0, 0]), record]);

  const broadcast = { broadcastMessage(packet) { return packet; } };
  const { nms } = await harness();
  nms.emit('postPublish', { ...session('a', '192.168.40.8'), broadcast });

  broadcast.broadcastMessage({ flags: 2, data: validData, size: validData.length });
  const empty = { flags: 2, data: Buffer.from([0x17, 0, 0, 0, 0]), size: 5 };
  const patched = broadcast.broadcastMessage(empty);

  assert.equal(patched.data.toString('hex'), validData.toString('hex'));
  assert.equal(patched.size, validData.length);
});

test('no inyecta nada antes de haber aprendido un SPS/PPS válido', async () => {
  const broadcast = { broadcastMessage(packet) { return packet; } };
  const { nms } = await harness();
  nms.emit('postPublish', { ...session('a', '192.168.40.8'), broadcast });

  const empty = { flags: 2, data: Buffer.from([0x17, 0, 0, 0, 0]), size: 5 };
  assert.equal(broadcast.broadcastMessage(empty), empty);
});

test('un paquete malformado no impide la difusión', async () => {
  let delivered = 0;
  const broadcast = {
    broadcastMessage() { delivered += 1; },
  };
  const { nms } = await harness();

  nms.emit('postPublish', { ...session('a', '192.168.1.10'), broadcast });
  const packet = {
    get flags() { throw new Error('flags inválidos'); },
  };

  assert.doesNotThrow(() => broadcast.broadcastMessage(packet));
  assert.equal(delivered, 1);
});

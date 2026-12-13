import http from 'node:http';
import { createRequire } from 'node:module';
import NodeMediaServer from 'node-media-server';
import { createConfig } from '../config.js';
import { createFrameRateMeter } from '../lib/fps.js';

const require = createRequire(import.meta.url);

/**
 * NodeMediaServer v4 fija su logger en `debug` e ignora `logType`, lo que
 * llenaba el archivo del servicio. Si el módulo expone su logger, bajamos el
 * nivel; si no, se mantiene el comportamiento por defecto.
 */
function quietenNmsLogger() {
  try {
    require('node-media-server/src/core/logger.js').level = 'error';
  } catch {
    // Versión distinta del paquete: no hacemos nada.
  }
}

function stripPort(address) {
  if (typeof address !== 'string') return null;
  const clean = address.trim().replace(/^::ffff:/, '');
  const ipv4 = /^(\d{1,3}(?:\.\d{1,3}){3})(?::\d+)?$/.exec(clean);
  return ipv4 ? ipv4[1] : clean;
}

// Identificadores de códec de FLV, los que llegan en los metadatos del stream.
const VIDEO_CODECS = { 2: 'H.263', 4: 'VP6', 7: 'H.264', 12: 'H.265', 13: 'AV1' };
const AUDIO_CODECS = { 1: 'ADPCM', 2: 'MP3', 10: 'AAC', 11: 'Speex' };

function codecLabel(table, value) {
  if (value === null || value === undefined || value === '') return null;
  const id = typeof value === 'number' ? value : Number.parseInt(String(value), 10);
  if (Number.isFinite(id) && table[id]) return table[id];
  return typeof value === 'string' ? value.slice(0, 24) : `Códec ${value}`;
}

/** Puente HTTP hacia el panel, con keep-alive para no abrir un socket por evento. */
export class DashboardBridge {
  #url;
  #agent;
  #logger;
  #down = false;

  constructor({ url, logger }) {
    this.#url = new URL(url);
    this.#logger = logger;
    // Un solo socket mantiene el orden de los eventos: con dos, un
    // "desconectado" podía llegar antes que su "conectado".
    this.#agent = new http.Agent({ keepAlive: true, maxSockets: 1, timeout: 5000 });
  }

  post(path, payload) {
    return this.#send(path, payload);
  }

  #send(path, payload) {
    return new Promise((resolve) => {
      const body = JSON.stringify(payload);
      const request = http.request(
        {
          hostname: this.#url.hostname,
          port: this.#url.port || 80,
          path,
          method: 'POST',
          agent: this.#agent,
          headers: {
            'Content-Type': 'application/json',
            'Content-Length': Buffer.byteLength(body),
          },
        },
        (response) => {
          response.resume();
          response.on('end', () => {
            if (this.#down) {
              this.#down = false;
              this.#logger.success('Panel de control reconectado');
            }
            resolve(response.statusCode ?? 0);
          });
        },
      );

      request.setTimeout(2000, () => request.destroy(new Error('tiempo de espera agotado')));
      request.on('error', (error) => {
        if (!this.#down) {
          this.#down = true;
          this.#logger.warn(`Panel no disponible (${error.message}); el streaming continúa.`);
        }
        resolve(0);
      });

      request.end(body);
    });
  }

  close() {
    this.#agent.destroy();
  }
}

/**
 * Servidor RTMP. Publica eventos y estadísticas reales del stream al panel.
 */
export class RtmpServer {
  #config;
  #logger;
  #bridge;
  #nms = null;
  #publisher = null;
  #players = new Map();

  #bitrateSample = null;
  #bitrateKbps = 0;
  #lastReceivedBytes = 0;
  #lastProgressAt = 0;
  #stallClosing = new Set();

  #frames = createFrameRateMeter();
  #measuredFps = null;
  #hookedBroadcasts = new WeakSet();

  #tickTimer = null;
  #heartbeatTimer = null;

  #nmsFactory;
  #pendingNotices = new Map();
  #announcedSessions = new Set();
  #learnedSequenceHeader = null;

  constructor({ config = createConfig(), logger, nmsFactory, bridge } = {}) {
    this.#config = config;
    this.#logger = logger ?? { debug() {}, info() {}, success() {}, warn() {}, error() {} };
    this.#nmsFactory = nmsFactory ?? ((nmsConfig) => new NodeMediaServer(nmsConfig));
    this.#bridge = bridge ?? new DashboardBridge({ url: config.dashboard.internalUrl, logger: this.#logger });
  }

  get bitrateKbps() {
    return this.#bitrateKbps;
  }

  async start() {
    const { rtmp } = this.#config;

    this.#nms = this.#nmsFactory({
      bind: this.#config.host,
      rtmp: { port: rtmp.port },
      // NodeMediaServer valida las firmas de publicación si hay secreto.
      auth: rtmp.streamKey ? { publish: true, play: false, secret: rtmp.streamKey } : undefined,
    });

    // El constructor de NodeMediaServer fuerza su logger a 'debug', así que
    // el nivel se ajusta después de crearlo (y antes de aceptar conexiones).
    quietenNmsLogger();
    this.#tuneSockets();

    this.#registerEvents();
    this.#nms.run();

    this.#publish({
      status: 'waiting_camera',
      lastEvent: 'Servidor iniciado, esperando conexiones',
      lastEventTime: new Date().toISOString(),
    });

    this.#startHeartbeat();
    this.#logger.success(`Servidor RTMP escuchando en el puerto ${rtmp.port}`);
    return this;
  }

  async stop(reason = 'Servidor RTMP detenido') {
    clearInterval(this.#tickTimer);
    clearInterval(this.#heartbeatTimer);
    this.#tickTimer = null;
    this.#heartbeatTimer = null;

    for (const timer of this.#pendingNotices.values()) clearTimeout(timer);
    this.#pendingNotices.clear();
    this.#announcedSessions.clear();

    await this.#publish({
      status: 'stopped',
      cameraConnected: false,
      obsConnected: false,
      cameraIP: null,
      obsIP: null,
      players: 0,
      lastEvent: reason,
      lastEventTime: new Date().toISOString(),
    });

    this.#bridge.close();
    this.#logger.warn(reason);
  }

  #registerEvents() {
    const nms = this.#nms;

    nms.on('postPublish', (session) => {
      // NMS emite postPublish ANTES de comprobar duplicados y auth: un path
      // ocupado por una sesión zombi llega hasta aquí y debe ignorarse.
      if (this.#publisher) return;
      this.#publisher = session;
      this.#bitrateSample = null;
      this.#bitrateKbps = 0;
      this.#measuredFps = null;
      this.#lastReceivedBytes = 0;
      this.#lastProgressAt = Date.now();
      this.#stallClosing.clear();
      this.#frames.reset();
      this.#hookFrames(session);
      const ip = stripPort(session.ip);
      this.#logger.debug(`Publicador ${session.id} registrado desde ${ip}`);
      // El estado se publica al final del gracia, junto al aviso. Así un
      // intento de publicación de milisegundos no enciende el panel.
      this.#scheduleNotice(session, {
        type: 'success',
        icon: 'video',
        message: `Cámara conectada desde ${ip}`,
      });

      this.#startSampling();
    });

    nms.on('donePublish', (session) => {
      // Un donePublish tardío de la sesión vieja no debe borrar la nueva.
      if (this.#publisher !== session) return;
      this.#publisher = null;
      this.#bitrateSample = null;
      this.#bitrateKbps = 0;
      this.#measuredFps = null;
      this.#stallClosing.delete(session.id);
      this.#frames.reset();

      const ip = stripPort(session.ip);
      const duration = Date.now() - (session.createTime ?? Date.now());
      if (this.#finishNotice(session)) {
        this.#logger.warn(`Cámara desconectada (${ip})`);
        this.#publish({
          ...this.#basics(),
          lastEvent: `Cámara desconectada (${ip})`,
          lastEventTime: new Date().toISOString(),
        });
        void this.#pushActivity({
          type: 'warning',
          icon: 'wifi-off',
          message: `Cámara desconectada (${ip})`,
        });
      } else {
        this.#logger.info(
          `Intento de publicación efímero: sesión ${session.id} desde ${ip}, ${duration} ms`,
        );
      }
    });

    nms.on('postPlay', (session) => {
      if (this.#players.has(session.id)) return;
      const ip = stripPort(session.ip);
      this.#players.set(session.id, ip);
      this.#logger.debug(`Reproductor ${session.id} registrado desde ${ip}`);
      this.#scheduleNotice(session, {
        type: 'success',
        icon: 'monitor',
        message: `OBS conectado desde ${ip}`,
      });

      this.#startSampling();
    });

    nms.on('donePlay', (session) => {
      // NMS también emite donePlay para sesiones rechazadas que nunca
      // llegaron a postPlay: no deben anunciarse como desconexión.
      if (!this.#players.has(session.id)) return;
      const ip = this.#players.get(session.id) ?? stripPort(session.ip);
      this.#logger.debug(
        `donePlay ${session.id} duración ${Date.now() - (session.createTime ?? Date.now())} ms`,
      );
      this.#players.delete(session.id);
      if (this.#finishNotice(session)) {
        this.#logger.warn(`OBS desconectado (${ip})`);
        this.#publish({
          ...this.#basics(),
          lastEvent: `OBS desconectado (${ip})`,
          lastEventTime: new Date().toISOString(),
        });
        void this.#pushActivity({
          type: 'warning',
          icon: 'wifi-off',
          message: `OBS desconectado (${ip})`,
        });
      }
    });

    nms.on('prePlay', (session) => {
      if (!session.broadcast?.publisher) {
        this.#logger.debug(`Reproductor ${session.id} esperando publicador`);
      }
    });
  }

  /**
   * Solo se anuncia una conexión si sobrevive al periodo de gracia. Un OBS
   * que abre y cierra en milisegundos no debe llenar el feed de actividad.
   */
  #scheduleNotice(session, activity) {
    const id = session.id;
    const previous = this.#pendingNotices.get(id);
    if (previous) clearTimeout(previous);

    const timer = setTimeout(() => {
      this.#pendingNotices.delete(id);
      this.#announcedSessions.add(id);
      this.#logger.success(activity.message);
      void this.#pushActivity(activity);
      this.#publish({
        ...this.#basics(),
        lastEvent: activity.message,
        lastEventTime: new Date().toISOString(),
      });
    }, this.#config.dashboard.connectionDebounceMs);
    timer.unref?.();
    this.#pendingNotices.set(id, timer);
  }

  /** Cancela el aviso pendiente; devuelve si ya se había anunciado. */
  #finishNotice(session) {
    const timer = this.#pendingNotices.get(session.id);
    if (timer) {
      clearTimeout(timer);
      this.#pendingNotices.delete(session.id);
    }
    return this.#announcedSessions.delete(session.id);
  }

  /** Estado base recalculado a partir de las sesiones activas. */
  #basics() {
    const hasPublisher = Boolean(this.#publisher);
    const hasPlayers = this.#players.size > 0;

    let status = 'waiting_camera';
    if (hasPublisher && hasPlayers) status = 'streaming';
    else if (hasPublisher) status = 'camera_only';
    else if (hasPlayers) status = 'obs_waiting_camera';

    const cameraIP = hasPublisher ? stripPort(this.#publisher?.ip) : null;
    const obsIP = hasPlayers ? [...this.#players.values()][0] : null;

    return {
      status,
      players: this.#players.size,
      // Van en cada latido para que el panel se recupere solo si se reinicia.
      cameraConnected: hasPublisher,
      cameraIP,
      obsConnected: hasPlayers,
      obsIP,
      stream: this.#streamSnapshot(),
    };
  }

  #streamSnapshot() {
    const publisher = this.#publisher;
    return {
      bitrateKbps: this.#bitrateKbps,
      width: publisher?.videoWidth ?? 0,
      height: publisher?.videoHeight ?? 0,
      // Los fps medidos mandan; los metadatos solo sirven hasta la 1.ª muestra.
      fps: this.#measuredFps ?? Math.round(Number(publisher?.videoFramerate) || 0),
      videoCodec: codecLabel(VIDEO_CODECS, publisher?.videoCodec),
      audioCodec: codecLabel(AUDIO_CODECS, publisher?.audioCodec),
    };
  }

  /**
   * NMS no activa TCP_NODELAY ni keep-alive en el socket RTMP. Sin NODELAY,
   * Nagle puede retener paquetes pequeños (audio) hasta ~40 ms.
   */
  #tuneSockets() {
    const tcpServer = this.#nms?.rtmpServer?.tcpServer;
    if (!tcpServer) {
      this.#logger.warn('No se pudo aplicar TCP_NODELAY: rtmpServer.tcpServer no disponible');
      return;
    }

    tcpServer.on('connection', (socket) => {
      socket.setNoDelay(true);
      socket.setKeepAlive(true, 5000);
    });
  }

  /**
   * Cuenta fotogramas de video (flags 3 = clave, 4 = inter) envolviendo el
   * despachador del broadcast: NMS no emite un evento por paquete.
   */
  #hookFrames(session) {
    const broadcast = session?.broadcast;
    if (!broadcast || typeof broadcast.broadcastMessage !== 'function') return;
    if (this.#hookedBroadcasts.has(broadcast)) return;

    const meter = this.#frames;
    const original = broadcast.broadcastMessage;

    broadcast.broadcastMessage = (packet) => {
      // Toda esta lógica es telemetría/compatibilidad: un paquete malformado
      // no debe tumbar la sesión del publicador ni impedir la difusión.
      try {
        if (packet?.flags === 3 || packet?.flags === 4) meter.count();

        // Aprende el sequence header real del emisor y lo reutiliza si otra
        // sesión publica uno vacío. NMS guarda este paquete como
        // rtmpVideoHeader, así que mutarlo antes del original corrige también
        // a los reproductores que se unan después.
        if (packet?.flags === 2) {
          if (packet.data?.length > 5 && packet.data[5] === 0x01) {
            this.#learnedSequenceHeader = Buffer.from(packet.data);
          } else if (this.#learnedSequenceHeader && packet.data?.length === 5) {
            packet.data = Buffer.from(this.#learnedSequenceHeader);
            packet.size = packet.data.length;
          }
        }
      } catch (error) {
        this.#logger.debug(`No se pudo procesar el paquete: ${error.message}`);
      }
      return original.call(broadcast, packet);
    };

    this.#hookedBroadcasts.add(broadcast);
  }

  /**
   * Muestreo del bitrate real: bytes recibidos del publicador por segundo.
   * Es la estadística que antes se inventaba con Math.random().
   */
  #startSampling() {
    if (this.#tickTimer) return;

    this.#tickTimer = setInterval(() => {
      const publisher = this.#publisher;
      if (!publisher) return;

      const bytes = publisher.inBytes || publisher.socket?.bytesRead || 0;
      const now = Date.now();
      const previous = this.#bitrateSample;

      if (previous && now > previous.at) {
        const seconds = (now - previous.at) / 1000;
        const delta = bytes - previous.bytes;
        if (delta >= 0) this.#bitrateKbps = Math.round((delta * 8) / 1000 / seconds);
      }

      this.#bitrateSample = { at: now, bytes };
      this.#watchForStall(publisher, bytes, now);
      this.#measuredFps = this.#frames.sample(now);
      this.#logger.debug(`Rendimiento: ${this.#bitrateKbps} kbps, ${this.#measuredFps} fps`);
      this.#publish({ ...this.#basics() });
    }, this.#config.metrics.intervalMs);

    this.#tickTimer.unref?.();
  }

  /**
   * Un publicador que deja de enviar bytes suele ser un socket zombi: NMS
   * mantiene ocupado el streamPath y rechaza los reintentos de la cámara.
   */
  #watchForStall(publisher, bytes, now) {
    if (bytes !== this.#lastReceivedBytes) {
      this.#lastReceivedBytes = bytes;
      this.#lastProgressAt = now;
      return;
    }

    if (now - this.#lastProgressAt <= this.#config.rtmp.stallTimeoutMs) return;
    if (this.#stallClosing.has(publisher.id)) return;

    this.#stallClosing.add(publisher.id);
    this.#logger.warn(`Publicador detenido, cerrando sesión ${publisher.id}`);
    publisher.socket?.destroy();
  }

  /**
   * Latido incondicional. Antes solo latía con cámara o reproductor, así que
   * un servidor ocioso dejaba de reportar y el panel lo daba por detenido a
   * los 30 s aunque el servicio siguiera en marcha.
   */
  #startHeartbeat() {
    if (this.#heartbeatTimer) return;

    this.#heartbeatTimer = setInterval(() => {
      this.#publish({ ...this.#basics() });
    }, this.#config.dashboard.heartbeatMs);

    this.#heartbeatTimer.unref?.();
  }

  #publish(patch) {
    return this.#bridge.post('/api/state', patch);
  }

  #pushActivity(activity) {
    return this.#bridge.post('/api/activity', activity);
  }
}

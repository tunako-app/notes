import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { OpenFgaClient } from '@openfga/sdk';
import {
  buildEvent,
  type EventType,
  Fga,
  Nats,
  subjectForType,
  TUNAKO_CONFIG,
  type TunakoConfig,
  TunakoModule,
  type Tuple,
} from '@tunako/nest';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import pg from 'pg';
import { NotesCards } from '../src/cards';
import { Collab } from '../src/collab';
import type { NotesConfig } from '../src/config';
import { LIFECYCLE_DURABLE } from '../src/lifecycle';
import { NotesModule } from '../src/notes.module';

// Real Postgres, NATS JetStream and OpenFGA (`npm run stack:services` of the platform). A test owns a database, a
// stream and an OpenFGA store, thrown away at the end.
const ADMIN_URL = process.env.TEST_ADMIN_DATABASE_URL ?? 'postgres://postgres@127.0.0.1:5132/postgres';
const FGA_URL = process.env.TEST_OPENFGA_URL ?? 'http://127.0.0.1:5180';
const PLATFORM = process.env.PLATFORM_DIR ?? join(__dirname, '../../platform');
const MODEL = JSON.parse(readFileSync(join(PLATFORM, 'stack/openfga/model.json'), 'utf8'), (_k, v) =>
  v === null ? undefined : v,
);

export const waitFor = async (cond: () => Promise<boolean> | boolean, ms = 15_000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await cond()) return;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error('waitFor timed out');
};

export interface Reply<T = unknown> {
  status: number;
  body: T;
  headers: Headers;
}

export type TestNotes = Awaited<ReturnType<typeof startNotes>>;

/** A stand-in for another app: answers what the test says and records what it was asked. */
export async function fakeApp(
  handler: (req: {
    method: string;
    url: string;
    body: unknown;
    auth: string;
  }) => { status: number; body?: unknown } | undefined,
) {
  const seen: Array<{ method: string; url: string; body: unknown; auth: string }> = [];
  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString();
      const entry = {
        method: req.method ?? '',
        url: req.url ?? '',
        body: text.startsWith('{') || text.startsWith('[') ? JSON.parse(text) : text,
        auth: req.headers.authorization ?? '',
      };
      seen.push(entry);
      const out = handler(entry) ?? { status: 404 };
      res.statusCode = out.status;
      res.setHeader('content-type', 'application/json');
      res.end(out.body === undefined ? '' : JSON.stringify(out.body));
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    seen,
    close: () => new Promise((r) => server.close(r)),
  };
}

export async function startNotes(
  opts: { config?: Partial<NotesConfig>; appUrls?: Record<string, string>; apps?: string[] } = {},
) {
  const id = randomBytes(4).toString('hex');
  const dbName = `notes_test_${id}`;
  const storeName = `notes-test-${id}`;

  const admin = new pg.Client({ connectionString: ADMIN_URL });
  await admin.connect();
  await admin.query(`CREATE DATABASE ${dbName}`);
  await admin.end();

  const storeId = (await new OpenFgaClient({ apiUrl: FGA_URL }).createStore({ name: storeName })).id;
  await new OpenFgaClient({ apiUrl: FGA_URL, storeId }).writeAuthorizationModel(MODEL);

  // Tunako ID stand-in: a JWKS endpoint and a key to sign tokens with.
  const { publicKey, privateKey } = await generateKeyPair('RS256');
  const jwk = { ...(await exportJWK(publicKey)), kid: 'k1', alg: 'RS256', use: 'sig' };
  const jwks: Server = createServer((_req, res) => {
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ keys: [jwk] }));
  });
  await new Promise<void>((r) => jwks.listen(0, '127.0.0.1', r));

  const module = await Test.createTestingModule({
    imports: [
      TunakoModule.forRoot({
        app: 'notes',
        migrationsDir: join(__dirname, '..', 'migrations'),
        cards: NotesCards,
        config: {
          databaseUrl: ADMIN_URL.replace(/\/postgres$/, `/${dbName}`),
          natsStream: `TEST_${id}`,
          natsSubjectPrefix: `tunakotest${id}`,
          openfgaUrl: FGA_URL,
          openfgaStoreName: storeName,
          oidcJwksUrl: `http://127.0.0.1:${(jwks.address() as AddressInfo).port}/jwks`,
          relay: false,
          enabledApps: (opts.apps ?? ['id', 'notes']) as never,
          appUrls: { ...new TunakoConfigDefaults().appUrls, ...opts.appUrls } as never,
        },
      }),
      NotesModule.register({
        collabDebounceMs: 100,
        collabMaxDebounceMs: 500,
        maintenanceMs: 0,
        background: false,
        ...opts.config,
      }),
    ],
  }).compile();
  const app: INestApplication = module.createNestApplication();
  app.setGlobalPrefix('api', { exclude: ['config.json'] });
  await app.listen(0, '127.0.0.1');
  app.get(Collab).attach(app.getHttpServer());
  const port = (app.getHttpServer().address() as AddressInfo).port;
  const url = `http://127.0.0.1:${port}`;

  const cfg = app.get<TunakoConfig>(TUNAKO_CONFIG);
  const nats = app.get(Nats);
  const fga = app.get(Fga);
  const pool = new pg.Pool({ connectionString: cfg.databaseUrl, max: 2 });
  const tokens = new Map<string, string>();

  const token = async (userId: string) => {
    let t = tokens.get(userId);
    if (!t) {
      t = await new SignJWT({ name: userId, org: 'acme' })
        .setProtectedHeader({ alg: 'RS256', kid: 'k1' })
        .setIssuer(cfg.oidcIssuer)
        .setAudience(cfg.oidcResource)
        .setSubject(userId)
        .setExpirationTime('30m')
        .sign(privateKey);
      tokens.set(userId, t);
    }
    return t;
  };

  async function call<T = unknown>(
    userId: string | null,
    method: string,
    path: string,
    body?: unknown,
    headers: Record<string, string> = {},
  ): Promise<Reply<T>> {
    const h: Record<string, string> = { ...headers };
    if (userId) h.Authorization = `Bearer ${await token(userId)}`;
    let payload: string | undefined;
    if (body !== undefined) {
      payload = JSON.stringify(body);
      h['content-type'] = 'application/json';
    }
    const res = await fetch(`${url}${path}`, { method, headers: h, body: payload });
    const type = res.headers.get('content-type') ?? '';
    const parsed = type.includes('json') ? await res.json() : Buffer.from(await res.arrayBuffer());
    return { status: res.status, body: parsed as T, headers: res.headers };
  }

  const outbox = async (type?: string) =>
    (
      await pool.query<{
        type: string;
        subject: string;
        // biome-ignore lint/suspicious/noExplicitAny: an event's data is read field by field in the assertions
        envelope: { data: Record<string, any>; actor?: string };
      }>('SELECT type, subject, envelope FROM outbox WHERE ($1::text IS NULL OR type = $1) ORDER BY seq', [
        type ?? null,
      ])
    ).rows;

  return {
    app,
    url,
    port,
    cfg,
    nats,
    fga,
    pool,
    token,
    call,
    outbox,
    get: <T = unknown>(u: string | null, p: string, h?: Record<string, string>) =>
      call<T>(u, 'GET', p, undefined, h),
    post: <T = unknown>(u: string | null, p: string, b?: unknown) => call<T>(u, 'POST', p, b ?? {}),
    put: <T = unknown>(u: string | null, p: string, b?: unknown) => call<T>(u, 'PUT', p, b ?? {}),
    patch: <T = unknown>(u: string | null, p: string, b?: unknown) => call<T>(u, 'PATCH', p, b ?? {}),
    del: <T = unknown>(u: string | null, p: string) => call<T>(u, 'DELETE', p),
    /** Writes OpenFGA tuples (what ID and People write in production). */
    grant: (t: Tuple[]) => fga.write(t),
    /** Publishes an event the way another app's outbox relay would, and waits until Notes has handled it. */
    async publish<T extends EventType>(type: T, subject: string, data: never, actor = 'system') {
      const event = buildEvent({ org: 'acme', app: type.split('.')[2], type, subject, actor, data });
      const { js, jsm } = await nats.ready();
      const ack = await js.publish(subjectForType(type, cfg.natsSubjectPrefix), JSON.stringify(event), {
        msgID: event.id,
      });
      await waitFor(async () => {
        const info = await jsm.consumers.info(cfg.natsStream, LIFECYCLE_DURABLE);
        return info.delivered.stream_seq >= ack.seq && info.num_pending === 0 && info.num_ack_pending === 0;
      });
      return event;
    },
    /** A member of the organization, optionally an admin. */
    async member(userId: string, opts: { admin?: boolean } = {}) {
      const t: Tuple[] = [{ user: `user:${userId}`, relation: 'member', object: 'organization:acme' }];
      if (opts.admin) t.push({ user: `user:${userId}`, relation: 'admin', object: 'organization:acme' });
      await fga.write(t);
    },
    async inTeam(userId: string, teamId: string) {
      await fga.write([{ user: `user:${userId}`, relation: 'member', object: `team:${teamId}` }]);
    },
    async stop() {
      await app.close();
      await new Promise((r) => jwks.close(r));
      await pool.end();
      await new OpenFgaClient({ apiUrl: FGA_URL, storeId }).deleteStore();
      const a = new pg.Client({ connectionString: ADMIN_URL });
      await a.connect();
      await a.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
      await a.end();
    },
  };
}

class TunakoConfigDefaults {
  appUrls = Object.fromEntries(
    [
      'id',
      'chat',
      'tasks',
      'drive',
      'hub',
      'mail',
      'crm',
      'ai',
      'docs',
      'notes',
      'forms',
      'home',
      'expenses',
      'people',
      'vault',
      'sign',
      'devices',
    ].map((a, i) => [a, `http://127.0.0.1:${5100 + i}`]),
  );
}

export const team = (id: string) => `urn:tunako:acme:id:team:${id}`;
export const employee = (id: string) => `urn:tunako:acme:people:employee:${id}`;

// The app-managed PostgreSQL with pgvector (plan, M3; docs/decisions/0006).
//
// - Binaries: theseus-rs PostgreSQL builds, unpacked into DATA/bin/postgres/<version>/, with
//   the pgvector files that ship inside the app (built in CI against the same archive) copied
//   into its lib and extension folders.
// - One cluster in DATA/pg/data, made with initdb: SCRAM passwords for every connection, TCP on
//   127.0.0.1 only, no Unix socket. A new free port at every start; nothing stores it, because
//   the engine gets the connection URL at launch.
// - Each profile gets its own role and database (ael_<profile>), with the vector extension.
// - Passwords come from the SecretStore. SQL goes to psql on stdin and passwords in its
//   environment, never on a command line, which other local users can read.
import fs from 'node:fs';
import path from 'node:path';
import type { ServiceState } from '../../shared/setup';
import type { RotatingLog } from '../log';

export interface CommandResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

export type CommandRunner = (
  command: string,
  args: string[],
  options: { env?: Record<string, string>; input?: string; timeoutMs?: number; cwd?: string },
) => Promise<CommandResult>;

export class PostgresError extends Error {
  override name = 'PostgresError';
}

export const ADMIN_ROLE = 'ael_admin';

/** The role and database of a profile: ael_ plus the profile name, lower case, `-` as `_`. */
export function databaseOf(profile: string): string {
  const name = `ael_${profile.toLowerCase().replace(/-/g, '_')}`;
  if (!/^[a-z0-9_]{5,63}$/.test(name)) throw new PostgresError(`no database name for profile ${profile}`);
  return name;
}

export function exe(platform: NodeJS.Platform, name: string): string {
  return platform === 'win32' ? `${name}.exe` : name;
}

/** The connection URL the engine gets on stdin. The password is URL-safe (base64url). */
export function storeUrl(profile: string, port: number, password: string): string {
  const db = databaseOf(profile);
  return `postgresql://${db}:${password}@127.0.0.1:${port}/${db}?connect_timeout=10`;
}

export interface PostgresDeps {
  run: CommandRunner;
  log: RotatingLog;
  platform: NodeJS.Platform;
  env: Record<string, string | undefined>;
}

/** The SQL that creates (or updates) a profile's role and database, idempotently. */
export function profileSql(profile: string, password: string): string {
  const db = databaseOf(profile);
  if (!/^[A-Za-z0-9_-]+$/.test(password)) throw new PostgresError('unexpected characters in a generated password');
  return [
    '\\set ON_ERROR_STOP on',
    `SELECT format('CREATE ROLE %I LOGIN', '${db}') WHERE NOT EXISTS (SELECT FROM pg_roles WHERE rolname = '${db}')\\gexec`,
    `ALTER ROLE ${db} WITH LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE PASSWORD '${password}';`,
    `SELECT format('CREATE DATABASE %I OWNER %I ENCODING ''UTF8''', '${db}', '${db}') WHERE NOT EXISTS (SELECT FROM pg_database WHERE datname = '${db}')\\gexec`,
    `REVOKE ALL ON DATABASE ${db} FROM PUBLIC;`,
    `GRANT ALL ON DATABASE ${db} TO ${db};`,
    `\\connect ${db}`,
    'CREATE EXTENSION IF NOT EXISTS vector;',
    `ALTER SCHEMA public OWNER TO ${db};`,
    '',
  ].join('\n');
}

/** The settings AEL adds to postgresql.conf after initdb. */
export const CONF_BLOCK = [
  '',
  '# Added by AEL: listen on loopback only, no Unix socket, few connections.',
  "listen_addresses = '127.0.0.1'",
  "unix_socket_directories = ''",
  'max_connections = 30',
  '',
].join('\n');

export class PostgresService {
  private stateValue: ServiceState = 'stopped';
  private error: string | null = null;
  private portValue: number | null = null;

  constructor(private readonly deps: PostgresDeps) {}

  get state(): ServiceState {
    return this.stateValue;
  }

  get lastError(): string | null {
    return this.error;
  }

  get port(): number | null {
    return this.stateValue === 'running' ? this.portValue : null;
  }

  private bin(root: string, name: string): string {
    return path.join(root, 'bin', exe(this.deps.platform, name));
  }

  /** PostgreSQL's own environment: no PG* variables from the person's shell. */
  private env(extra: Record<string, string> = {}): Record<string, string> {
    const env: Record<string, string> = {};
    for (const [key, value] of Object.entries(this.deps.env)) {
      if (value === undefined || key.startsWith('PG') || key.startsWith('ELECTRON_') || key === 'NODE_OPTIONS') continue;
      env[key] = value;
    }
    return { ...env, PGCONNECT_TIMEOUT: '10', ...extra };
  }

  private async check(what: string, result: Promise<CommandResult>): Promise<string> {
    const done = await result;
    if (done.code !== 0) {
      const detail = (done.stderr || done.stdout).trim().split('\n').slice(-6).join('\n');
      throw new PostgresError(`${what} failed (exit ${done.code}): ${detail}`);
    }
    return done.stdout;
  }

  /** Where pg_config says extension libraries and control files go. */
  async extensionDirs(root: string): Promise<{ lib: string; extension: string }> {
    const out = await this.check('pg_config', this.deps.run(this.bin(root, 'pg_config'), ['--pkglibdir', '--sharedir'], { env: this.env() }));
    const [lib, share] = out.trim().split(/\r?\n/).map((l) => l.trim());
    if (!lib || !share) throw new PostgresError('pg_config gave no library or share folder');
    return { lib, extension: path.join(share, 'extension') };
  }

  /** Copies the bundled pgvector (lib/ and extension/) into the PostgreSQL tree. */
  async addPgvector(root: string, pgvectorDir: string): Promise<string[]> {
    const dirs = await this.extensionDirs(root);
    const copied: string[] = [];
    for (const [from, to] of [
      [path.join(pgvectorDir, 'lib'), dirs.lib],
      [path.join(pgvectorDir, 'extension'), dirs.extension],
    ] as const) {
      if (!fs.existsSync(from)) throw new PostgresError(`pgvector is incomplete: ${from} is missing`);
      fs.mkdirSync(to, { recursive: true });
      for (const name of fs.readdirSync(from)) {
        fs.copyFileSync(path.join(from, name), path.join(to, name));
        copied.push(name);
      }
    }
    if (!copied.includes('vector.control')) throw new PostgresError('pgvector is incomplete: vector.control is missing');
    return copied;
  }

  async hasPgvector(root: string): Promise<boolean> {
    try {
      const dirs = await this.extensionDirs(root);
      return fs.existsSync(path.join(dirs.extension, 'vector.control')) && fs.readdirSync(dirs.lib).some((n) => /^vector\.(so|dylib|dll)$/.test(n));
    } catch {
      return false;
    }
  }

  isInitialized(cluster: string): boolean {
    return fs.existsSync(path.join(cluster, 'PG_VERSION'));
  }

  /** initdb with SCRAM for every connection and the AEL settings. */
  async init(root: string, cluster: string, adminPassword: string): Promise<void> {
    if (this.isInitialized(cluster)) return;
    fs.mkdirSync(path.dirname(cluster), { recursive: true, mode: 0o700 });
    const pwfile = path.join(path.dirname(cluster), `.pwfile-${process.pid}`);
    fs.writeFileSync(pwfile, `${adminPassword}\n`, { mode: 0o600 });
    try {
      await this.check(
        'initdb',
        this.deps.run(
          this.bin(root, 'initdb'),
          ['-D', cluster, '-U', ADMIN_ROLE, `--pwfile=${pwfile}`, '--auth=scram-sha-256', '-E', 'UTF8', '--locale=C', '--no-instructions'],
          { env: this.env(), timeoutMs: 180_000 },
        ),
      );
    } catch (error) {
      fs.rmSync(cluster, { recursive: true, force: true }); // a half-made cluster would block the next try
      throw error;
    } finally {
      fs.rmSync(pwfile, { force: true });
    }
    fs.appendFileSync(path.join(cluster, 'postgresql.conf'), CONF_BLOCK);
    this.deps.log.info('postgres', `initialized the cluster in ${cluster}`);
  }

  async running(root: string, cluster: string): Promise<boolean> {
    if (!this.isInitialized(cluster)) return false;
    const result = await this.deps.run(this.bin(root, 'pg_ctl'), ['status', '-D', cluster], { env: this.env(), timeoutMs: 20_000 });
    return result.code === 0;
  }

  /** Starts the cluster on `port`. A server left from a killed session is stopped first. */
  async start(root: string, cluster: string, port: number, logFile: string): Promise<number> {
    this.error = null;
    this.stateValue = 'starting';
    try {
      if (await this.running(root, cluster)) {
        this.deps.log.warn('postgres', 'a server from an earlier session is still running; stopping it');
        await this.check('pg_ctl stop', this.deps.run(this.bin(root, 'pg_ctl'), ['stop', '-D', cluster, '-m', 'fast', '-w', '-t', '60'], { env: this.env(), timeoutMs: 90_000 }));
      }
      fs.mkdirSync(path.dirname(logFile), { recursive: true, mode: 0o700 });
      await this.check(
        'pg_ctl start',
        this.deps.run(this.bin(root, 'pg_ctl'), ['start', '-D', cluster, '-l', logFile, '-w', '-t', '60', '-o', `-p ${port}`], {
          env: this.env(),
          timeoutMs: 90_000,
        }),
      );
    } catch (error) {
      this.stateValue = 'failed';
      this.error = error instanceof Error ? error.message : String(error);
      throw error;
    }
    this.portValue = port;
    this.stateValue = 'running';
    this.deps.log.info('postgres', `PostgreSQL is running on 127.0.0.1:${port}`);
    return port;
  }

  async stop(root: string, cluster: string): Promise<void> {
    if (this.stateValue === 'absent') return;
    this.stateValue = 'stopped';
    this.portValue = null;
    if (!this.isInitialized(cluster) || !fs.existsSync(this.bin(root, 'pg_ctl'))) return;
    const result = await this.deps.run(this.bin(root, 'pg_ctl'), ['stop', '-D', cluster, '-m', 'fast', '-w', '-t', '60'], {
      env: this.env(),
      timeoutMs: 90_000,
    });
    if (result.code === 0) this.deps.log.info('postgres', 'PostgreSQL stopped');
  }

  /** psql as the admin role, reading `sql` from stdin. */
  async admin(root: string, port: number, adminPassword: string, sql: string, database = 'postgres'): Promise<string> {
    return this.check(
      'psql',
      this.deps.run(this.bin(root, 'psql'), ['-h', '127.0.0.1', '-p', String(port), '-U', ADMIN_ROLE, '-d', database, '-X', '-q', '-v', 'ON_ERROR_STOP=1', '-f', '-'], {
        env: this.env({ PGPASSWORD: adminPassword }),
        input: sql,
        timeoutMs: 60_000,
      }),
    );
  }

  async ensureDatabase(root: string, port: number, adminPassword: string, profile: string, password: string): Promise<void> {
    await this.admin(root, port, adminPassword, profileSql(profile, password));
    this.deps.log.info('postgres', `database ${databaseOf(profile)} is ready, with pgvector`);
  }

  /** A pg_dump of the profile's database into `dir`; keeps the newest `keep`. */
  async backup(root: string, port: number, profile: string, password: string, dir: string, now: Date, keep = 7): Promise<string> {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const db = databaseOf(profile);
    const stamp = now.toISOString().replace(/[:.]/g, '-');
    const file = path.join(dir, `${db}-${stamp}.dump`);
    await this.check(
      'pg_dump',
      this.deps.run(this.bin(root, 'pg_dump'), ['-h', '127.0.0.1', '-p', String(port), '-U', db, '-d', db, '-Fc', '-f', file], {
        env: this.env({ PGPASSWORD: password }),
        timeoutMs: 30 * 60_000,
      }),
    );
    const dumps = fs
      .readdirSync(dir)
      .filter((n) => n.startsWith(`${db}-`) && n.endsWith('.dump'))
      .sort();
    for (const old of dumps.slice(0, Math.max(0, dumps.length - keep))) fs.rmSync(path.join(dir, old), { force: true });
    this.deps.log.info('postgres', `backed up ${db} to ${file}`);
    return file;
  }
}

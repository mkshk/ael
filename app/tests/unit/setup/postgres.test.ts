import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { ADMIN_ROLE, CONF_BLOCK, databaseOf, PostgresError, PostgresService, profileSql, storeUrl, type CommandRunner } from '../../../src/main/setup/postgres';
import { tempDir, tempLog } from './helpers';

const PASSWORD = 'Abc_def-123'.repeat(4);

interface Ran {
  command: string;
  args: string[];
  env: Record<string, string>;
  input?: string;
}

/** Records every command; `answer` decides what each returns. */
function runner(answer: (r: Ran) => { code?: number; stdout?: string; stderr?: string } = () => ({})): { run: CommandRunner; ran: Ran[] } {
  const ran: Ran[] = [];
  const run: CommandRunner = async (command, args, options) => {
    const r: Ran = { command, args, env: options.env ?? {}, ...(options.input !== undefined ? { input: options.input } : {}) };
    ran.push(r);
    const a = answer(r);
    return { code: a.code ?? 0, stdout: a.stdout ?? '', stderr: a.stderr ?? '' };
  };
  return { run, ran };
}

describe('names, URLs and SQL', () => {
  it('gives each profile its own role and database', () => {
    expect(databaseOf('default')).toBe('ael_default');
    expect(databaseOf('Work-2')).toBe('ael_work_2');
    expect(() => databaseOf('a b')).toThrow(PostgresError);
    expect(storeUrl('default', 5433, PASSWORD)).toBe(`postgresql://ael_default:${PASSWORD}@127.0.0.1:5433/ael_default?connect_timeout=10`);
  });

  it('creates the role and database only when missing, and adds pgvector', () => {
    const sql = profileSql('default', PASSWORD);
    expect(sql).toContain("WHERE NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'ael_default')\\gexec");
    expect(sql).toContain(`ALTER ROLE ael_default WITH LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE PASSWORD '${PASSWORD}';`);
    expect(sql).toContain('REVOKE ALL ON DATABASE ael_default FROM PUBLIC;');
    expect(sql).toContain('\\connect ael_default\nCREATE EXTENSION IF NOT EXISTS vector;');
    expect(() => profileSql('default', "x'; DROP TABLE t; --")).toThrow(PostgresError);
  });

  it('listens on loopback only, with no Unix socket', () => {
    expect(CONF_BLOCK).toContain("listen_addresses = '127.0.0.1'");
    expect(CONF_BLOCK).toContain("unix_socket_directories = ''");
  });
});

describe('PostgresService', () => {
  const env = { PATH: '/bin', PGPASSWORD: 'leak', PGHOST: 'elsewhere', HOME: '/h' };

  it('initializes the cluster with SCRAM, a password file it deletes, and the AEL settings', async () => {
    const dir = tempDir();
    const cluster = path.join(dir, 'pg', 'data');
    let pwfile = '';
    const { run, ran } = runner((r) => {
      pwfile = r.args.find((a) => a.startsWith('--pwfile='))?.slice('--pwfile='.length) ?? '';
      expect(fs.readFileSync(pwfile, 'utf8')).toBe(`${PASSWORD}\n`);
      fs.mkdirSync(cluster, { recursive: true });
      fs.writeFileSync(path.join(cluster, 'PG_VERSION'), '17\n');
      fs.writeFileSync(path.join(cluster, 'postgresql.conf'), '# defaults\n');
      return {};
    });
    const pg = new PostgresService({ run, log: tempLog(), platform: 'linux', env });
    await pg.init('/pg', cluster, PASSWORD);
    expect(ran[0]?.command).toBe(path.join('/pg', 'bin', 'initdb'));
    expect(ran[0]?.args).toEqual(expect.arrayContaining(['-U', ADMIN_ROLE, '--auth=scram-sha-256', '-E', 'UTF8']));
    expect(ran[0]?.args.join(' ')).not.toContain(PASSWORD);
    expect(ran[0]?.env.PGPASSWORD).toBeUndefined();
    expect(ran[0]?.env.PGHOST).toBeUndefined();
    expect(fs.existsSync(pwfile)).toBe(false);
    expect(fs.readFileSync(path.join(cluster, 'postgresql.conf'), 'utf8')).toBe(`# defaults\n${CONF_BLOCK}`);
    await pg.init('/pg', cluster, PASSWORD);
    expect(ran).toHaveLength(1); // already initialized
  });

  it('removes a half-made cluster when initdb fails', async () => {
    const dir = tempDir();
    const cluster = path.join(dir, 'data');
    const { run } = runner(() => {
      fs.mkdirSync(cluster, { recursive: true });
      return { code: 1, stderr: 'initdb: error: out of disk' };
    });
    const pg = new PostgresService({ run, log: tempLog(), platform: 'linux', env });
    await expect(pg.init('/pg', cluster, PASSWORD)).rejects.toThrow('out of disk');
    expect(fs.existsSync(cluster)).toBe(false);
  });

  it('starts on the given port, stopping a server left from a killed session first', async () => {
    const dir = tempDir();
    const cluster = path.join(dir, 'data');
    fs.mkdirSync(cluster);
    fs.writeFileSync(path.join(cluster, 'PG_VERSION'), '17');
    const { run, ran } = runner((r) => (r.args[0] === 'status' ? { code: 0 } : {}));
    const pg = new PostgresService({ run, log: tempLog(), platform: 'win32', env });
    expect(await pg.start('C:\\pg', cluster, 55001, path.join(dir, 'logs', 'postgres.log'))).toBe(55001);
    expect(ran.map((r) => `${path.basename(r.command)} ${r.args[0]}`)).toEqual(['pg_ctl.exe status', 'pg_ctl.exe stop', 'pg_ctl.exe start']);
    expect(ran[2]?.args).toEqual(expect.arrayContaining(['-w', '-o', '-p 55001']));
    expect(pg.port).toBe(55001);
    await pg.stop('C:\\pg', cluster);
    expect(pg.port).toBeNull();
    expect(pg.state).toBe('stopped');
  });

  it('reports a failed start', async () => {
    const dir = tempDir();
    const { run } = runner((r) => (r.args[0] === 'start' ? { code: 1, stderr: 'could not bind IPv4 address' } : { code: 3 }));
    const pg = new PostgresService({ run, log: tempLog(), platform: 'linux', env });
    await expect(pg.start('/pg', path.join(dir, 'data'), 1, path.join(dir, 'pg.log'))).rejects.toThrow('could not bind');
    expect(pg.state).toBe('failed');
    expect(pg.lastError).toContain('could not bind');
  });

  it('sends SQL on stdin and the password in the environment, never on the command line', async () => {
    const { run, ran } = runner();
    const pg = new PostgresService({ run, log: tempLog(), platform: 'linux', env });
    await pg.ensureDatabase('/pg', 5433, 'admin-secret-1234', 'default', PASSWORD);
    expect(ran[0]?.args).toEqual(['-h', '127.0.0.1', '-p', '5433', '-U', ADMIN_ROLE, '-d', 'postgres', '-X', '-q', '-v', 'ON_ERROR_STOP=1', '-f', '-']);
    expect(ran[0]?.env.PGPASSWORD).toBe('admin-secret-1234');
    expect(ran[0]?.input).toBe(profileSql('default', PASSWORD));
  });

  it('copies pgvector into the folders pg_config names', async () => {
    const dir = tempDir();
    const lib = path.join(dir, 'pg', 'lib', 'postgresql');
    const share = path.join(dir, 'pg', 'share', 'postgresql');
    const vector = path.join(dir, 'pgvector');
    fs.mkdirSync(path.join(vector, 'lib'), { recursive: true });
    fs.mkdirSync(path.join(vector, 'extension'), { recursive: true });
    fs.writeFileSync(path.join(vector, 'lib', 'vector.so'), 'elf');
    fs.writeFileSync(path.join(vector, 'extension', 'vector.control'), 'control');
    fs.writeFileSync(path.join(vector, 'extension', 'vector--1.0.0.sql'), 'sql');
    const { run } = runner(() => ({ stdout: `${lib}\n${share}\n` }));
    const pg = new PostgresService({ run, log: tempLog(), platform: 'linux', env });
    expect(await pg.hasPgvector(path.join(dir, 'pg'))).toBe(false);
    expect((await pg.addPgvector(path.join(dir, 'pg'), vector)).sort()).toEqual(['vector--1.0.0.sql', 'vector.control', 'vector.so']);
    expect(fs.readFileSync(path.join(share, 'extension', 'vector.control'), 'utf8')).toBe('control');
    expect(await pg.hasPgvector(path.join(dir, 'pg'))).toBe(true);
  });

  it('backs up with pg_dump and keeps the newest seven', async () => {
    const dir = tempDir();
    const backups = path.join(dir, 'backups');
    fs.mkdirSync(backups);
    for (let i = 1; i <= 8; i++) fs.writeFileSync(path.join(backups, `ael_default-2026-12-0${i}T00-00-00-000Z.dump`), '');
    const { run, ran } = runner((r) => {
      fs.writeFileSync(r.args[r.args.indexOf('-f') + 1] as string, 'dump');
      return {};
    });
    const pg = new PostgresService({ run, log: tempLog(), platform: 'linux', env });
    const file = await pg.backup('/pg', 5433, 'default', PASSWORD, backups, new Date('2026-12-23T10:00:00Z'));
    expect(path.basename(file)).toBe('ael_default-2026-12-23T10-00-00-000Z.dump');
    expect(ran[0]?.env.PGPASSWORD).toBe(PASSWORD);
    expect(ran[0]?.args).toEqual(expect.arrayContaining(['-U', 'ael_default', '-Fc']));
    const left = fs.readdirSync(backups).sort();
    expect(left).toHaveLength(7);
    expect(left.at(-1)).toBe(path.basename(file));
    expect(left[0]).toBe('ael_default-2026-12-03T00-00-00-000Z.dump');
  });
});

// `GET /v1/doctor` (engine/docs/DOCTOR.md) reshaped into the Machine view the wizard shows.
import { z } from 'zod';
import { MachineSchema, type Machine } from '../../shared/setup';
import { EngineRequestError } from '../engine/client';

const n = z.number().int().nonnegative().nullable().optional();
const s = z.string().nullable().optional();

const RawDoctor = z.object({
  schema: z.literal('ael-doctor/1'),
  os: z.object({ system: z.string(), name: z.string(), version: s, arch: z.string(), wsl: z.boolean().optional(), translated: z.boolean().optional() }),
  cpu: z.object({ model: s, cores: n, threads: n, avx2: z.boolean().nullable().optional() }),
  memory: z.object({ total_bytes: n, available_bytes: n }),
  disk: z.object({ path: z.string(), total_bytes: n, free_bytes: n }),
  gpus: z.array(
    z.object({
      vendor: z.string(),
      name: s,
      vram_bytes: n,
      unified_memory_bytes: n,
      driver: s,
      cuda: s,
      metal: s,
      usable: z.boolean(),
      note: s,
    }),
  ),
  containers: z.object({
    docker: z.object({ present: z.boolean(), running: z.boolean(), version: s }),
    podman: z.object({ present: z.boolean(), version: s }),
  }),
  display: z.object({ server: z.string(), xwayland: z.boolean().optional() }),
  ollama: z.object({
    binary: s,
    servers: z.array(z.object({ url: z.string(), source: z.string(), version: s, models: z.array(z.object({ name: z.string() })) })),
    not_probed: z.array(z.string()),
  }),
  tier: z.object({ id: z.enum(['T0', 'T1', 'T2', 'T3']), accelerator: z.string(), reason: z.string(), describe: z.string() }),
  warnings: z.array(z.string()),
});

export function toMachine(raw: unknown): Machine {
  const parsed = RawDoctor.safeParse(raw);
  if (!parsed.success) throw new EngineRequestError('bad_response', `the engine's doctor report was not understood: ${parsed.error.issues[0]?.message ?? ''}`);
  const d = parsed.data;
  return MachineSchema.parse({
    os: { system: d.os.system, name: d.os.name, version: d.os.version ?? null, arch: d.os.arch, wsl: !!d.os.wsl, translated: !!d.os.translated },
    cpu: { model: d.cpu.model ?? null, cores: d.cpu.cores ?? null, threads: d.cpu.threads ?? null, avx2: d.cpu.avx2 ?? null },
    memory: { totalBytes: d.memory.total_bytes ?? null, availableBytes: d.memory.available_bytes ?? null },
    disk: { path: d.disk.path, totalBytes: d.disk.total_bytes ?? null, freeBytes: d.disk.free_bytes ?? null },
    gpus: d.gpus.map((g) => ({
      vendor: g.vendor,
      name: g.name ?? null,
      vramBytes: g.vram_bytes ?? null,
      unifiedMemoryBytes: g.unified_memory_bytes ?? null,
      driver: g.driver ?? null,
      cuda: g.cuda ?? null,
      metal: g.metal ?? null,
      usable: g.usable,
      note: g.note ?? null,
    })),
    containers: {
      docker: { present: d.containers.docker.present, running: d.containers.docker.running, version: d.containers.docker.version ?? null },
      podman: { present: d.containers.podman.present, version: d.containers.podman.version ?? null },
    },
    display: { server: d.display.server, xwayland: !!d.display.xwayland },
    ollama: {
      binary: d.ollama.binary ?? null,
      servers: d.ollama.servers.map((srv) => ({ url: srv.url, source: srv.source, version: srv.version ?? null, models: srv.models.map((m) => m.name) })),
      notProbed: d.ollama.not_probed,
    },
    tier: d.tier,
    warnings: d.warnings,
  });
}

import path from 'node:path';
import { mkdir, open, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import type { NetworkSnapshot, NetworkProject, NetworkReading } from '@hyd/domain' with { 'resolution-mode': 'import' };
import { boundedRead, digest } from './atomic-file.cjs';
import { CliFailure, errorText } from './cli-project.cjs';

const limit = 128 * 1024 * 1024;
const header = '\uFEFFtime_s,tick,control_sequence,kind,id,port,quantity,unit,value,missing_reason\r\n';
const csvCell = (s: string) => '"' + (/^[=+\-@\t\r]/.test(s) ? "'" : '') + s.replaceAll('"', '""') + '"';
export function signals(project: NetworkProject, point: NetworkSnapshot): NetworkReading[] {
  const readings = [...point.readings];
  for (const pump of project.design.components.filter((c) => c.typeId === 'pump')) {
    const pressure = (port: string) =>
      point.readings.find(
        (r) =>
          r.quantity === 'pressure' &&
          r.location.kind === 'port' &&
          r.location.componentId === pump.id &&
          r.location.portId === port,
      )?.value;
    const p = pressure('P'),
      s = pressure('S');
    readings.push({
      location: { kind: 'component', componentId: pump.id },
      quantity: 'differential-pressure',
      unit: 'Pa',
      value:
        p?.kind === 'known' && s?.kind === 'known'
          ? { kind: 'known', value: p.value - s.value }
          : { kind: 'unknown', reason: '缺少同帧 P 或 S 口压力' },
    });
  }
  return readings;
}

export async function beginResults(out: string) {
  const directory = path.resolve(out);
  try {
    await mkdir(path.dirname(directory), { recursive: true });
    await mkdir(directory);
    const stream = await open(path.join(directory, 'samples.csv'), 'wx');
    const hash = createHash('sha256');
    let bytes = 0,
      count = 0;
    async function append(data: string) {
      const n = Buffer.byteLength(data);
      if (bytes + n > limit) throw new CliFailure(6, '采样文件超出 128 MiB，请缩短仿真时间。');
      await stream.writeFile(data);
      bytes += n;
      hash.update(data);
    }
    try {
      await append(header);
    } catch (e) {
      await stream.close();
      throw e;
    }
    return {
      directory,
      async sample(point: NetworkSnapshot, rows: readonly NetworkReading[]) {
        const { tick, timeS, controlSequence } = point.identity;
        const lines = rows.map(({ location: l, quantity, unit, value }) => {
          const id = l.kind === 'node' ? l.nodeId : l.kind === 'connection' ? l.connectionId : l.componentId;
          return [
            timeS,
            tick,
            controlSequence,
            l.kind,
            csvCell(id),
            csvCell(l.kind === 'port' ? l.portId : ''),
            quantity,
            unit,
            value.kind === 'known' ? value.value : '',
            value.kind === 'unknown' ? csvCell(value.reason) : '',
          ].join(',');
        });
        try {
          await append(lines.join('\r\n') + '\r\n');
          count++;
        } catch (error) {
          throw new CliFailure(6, errorText(error));
        }
      },
      async finish(summary: object) {
        try {
          await stream.close();
          const result = {
            format: 'DeatalosRun',
            version: 1,
            ...summary,
            samples: { count, sha256: hash.digest('hex') },
          };
          const payload = JSON.stringify(result, null, 2) + '\n';
          if (Buffer.byteLength(payload) > 16 * 1024 * 1024) throw new Error('结果清单超过 16 MiB。');
          await writeFile(path.join(directory, 'run.json'), payload, { flag: 'wx' });
          await writeFile(path.join(directory, 'run.sha256'), digest(payload) + '\n', { flag: 'wx' });
          return result;
        } catch (error) {
          throw new CliFailure(6, '保存结果失败 ' + errorText(error));
        }
      },
    };
  } catch (error) {
    throw new CliFailure(6, '无法新建输出目录，请指定未占用的位置。' + errorText(error));
  }
}
function record(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}
export async function readResults(input: string, output?: string) {
  const folder = path.resolve(input);
  const manifest = await boundedRead(path.join(folder, 'run.json'), 16 * 1024 * 1024);
  const checksum = await boundedRead(path.join(folder, 'run.sha256'), 128);
  if (digest(manifest) !== checksum.toString().trim()) throw new CliFailure(2, '运行结果清单校验失败。');
  const result: unknown = JSON.parse(manifest.toString('utf8'));
  if (
    !record(result) ||
    result.format !== 'DeatalosRun' ||
    result.version !== 1 ||
    !record(result.samples) ||
    typeof result.runId !== 'string'
  )
    throw new CliFailure(2, '运行结果格式不受支持。');
  const data = await boundedRead(path.join(folder, 'samples.csv'), limit);
  if (result.samples.sha256 !== digest(data)) throw new CliFailure(2, '采样文件与本次运行不匹配。');
  if (!output) return result;
  if (path.extname(output).toLowerCase() !== '.csv') throw new CliFailure(2, '请指定 .csv 输出文件。');
  try {
    await mkdir(path.dirname(path.resolve(output)), { recursive: true });
    await writeFile(output, data, { flag: 'wx' });
  } catch (error) {
    throw new CliFailure(6, 'CSV 写入失败，已有文件不会覆盖。' + errorText(error));
  }
  return { runId: result.runId, csv: path.resolve(output), samples: result.samples };
}

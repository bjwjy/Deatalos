import { sameNetworkIdentity, type CurveRequest, type NetworkExportCapture } from '@hyd/application';
import type { NetworkIdentity } from '@hyd/domain';
import type { CurveScopeRange } from './network-curve-svg.mjs';

type Target = CurveRequest['target'];
type Keys = CurveRequest['keys'];
export const curveHistoryLimit = 2;
interface Display {
  readonly title: string;
  readonly paper: string;
  readonly explanation: boolean;
  readonly from: string;
  readonly to: string;
  readonly maximum: string;
  readonly tolerance: string;
  readonly perFile: string;
  readonly exportScope: string;
  readonly viewport: CurveScopeRange | undefined;
  readonly recentSeconds: number | null;
}
interface Stored {
  readonly marks: readonly { readonly identity: NetworkIdentity; readonly key: Keys[number] }[];
  readonly settings: (Display & { readonly first: number; readonly last: number }) | undefined;
}
// A history page is requested through the current run. Its selected point, not
// the request anchor, identifies the run the user is actually looking at.
function runKey(source: NetworkExportCapture): string {
  const { documentSessionId, physicsRevision, simulationSessionId } = source.view.point.identity;
  return JSON.stringify([source.view.document.projectId, documentSessionId, physicsRevision, simulationSessionId]);
}
const quantityKey = (target: Target) => JSON.stringify([target.objectKind, target.objectId, target.field]);

function restoreDisplay(saved: Stored['settings'], source: NetworkExportCapture): Display | undefined {
  const first = source.samples[0]?.identity.timeS;
  const last = source.samples.at(-1)?.identity.timeS;
  if (!saved || first === undefined || last === undefined) return;
  if (saved.first === first && saved.last === last) return saved;
  const from = Number(saved.from),
    to = Number(saved.to);
  const full = from === saved.first && to === saved.last;
  const keepRange = !full && from <= to && from <= last && to >= first;
  const view = saved.viewport;
  return {
    ...saved,
    from: String(keepRange ? Math.max(first, from) : first),
    to: String(keepRange ? Math.min(last, to) : last),
    viewport: view && view.xMin <= last && view.xMax >= first ? view : undefined,
  };
}

/** Only small per-quantity settings and up to 16 sample identities are held.
 * The active source list bounds the runs and quantities. No curves or plots
 * are retained by a closed dialog. */
export function createCurveViews() {
  const runs = new Map<string, { views: Map<string, Stored>; lastTarget?: Target }>();
  let session = '',
    revision = -1;
  return {
    select(documentSessionId: string, physicsRevision: number) {
      if (session === documentSessionId && revision === physicsRevision) return;
      runs.clear();
      session = documentSessionId;
      revision = physicsRevision;
    },
    retain(sources: Iterable<NetworkExportCapture>) {
      const current = new Map([...sources].map((s) => [runKey(s), s]));
      for (const [id, run] of runs) {
        const source = current.get(id);
        if (!source) {
          runs.delete(id);
          continue;
        }
        const available = new Set(source.view.quantities.map(quantityKey));
        for (const key of run.views.keys()) if (!available.has(key)) run.views.delete(key);
        if (run.lastTarget && !available.has(quantityKey(run.lastTarget))) delete run.lastTarget;
      }
    },
    preferred(source: NetworkExportCapture) {
      return runs.get(runKey(source))?.lastTarget;
    },
    remember(source: NetworkExportCapture, target: Target, keys: Keys, display?: Display) {
      const first = source.samples[0]?.identity.timeS;
      const last = source.samples.at(-1)?.identity.timeS;
      if (first === undefined || last === undefined) return;
      const id = runKey(source),
        field = quantityKey(target);
      const run = runs.get(id) ?? { views: new Map<string, Stored>(), lastTarget: target };
      // Even if history reads repeatedly fail, keep at most a current run
      // and the same number of past runs the selector can present.
      runs.delete(id);
      runs.set(id, run);
      if (runs.size > 1 + curveHistoryLimit) {
        const oldest = runs.keys().next().value;
        if (oldest !== undefined) runs.delete(oldest);
      }
      if (display) run.lastTarget = target;
      const marks = keys.flatMap((key) => {
        const sample = source.samples[key.sampleIndex];
        return sample ? [{ identity: sample.identity, key }] : [];
      });
      run.views.set(field, {
        marks,
        settings: display ? { ...display, first, last } : run.views.get(field)?.settings,
      });
    },
    restore(source: NetworkExportCapture, target: Target) {
      const saved = runs.get(runKey(source))?.views.get(quantityKey(target));
      const keys =
        saved?.marks.flatMap(({ identity, key }) => {
          // A rolling recording can reuse an index for another tick. A dropped
          // sample is never reassigned to the closest time or to a new control.
          const at = source.samples[key.sampleIndex];
          if (at && sameNetworkIdentity(at.identity, identity)) return [key];
          const sampleIndex = source.samples.findIndex((s) => sameNetworkIdentity(s.identity, identity));
          return sampleIndex < 0 ? [] : [{ ...key, sampleIndex }];
        }) ?? [];
      return { keys, display: restoreDisplay(saved?.settings, source) };
    },
  };
}

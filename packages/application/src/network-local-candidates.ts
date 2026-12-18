import { type NetworkProject } from '@hyd/domain';
import { compactParallelRails } from './network-rail-candidate.js';
import { localShortStep } from './network-short-step.js';
import { changedDrawing } from './network-routing-change.js';
import { parallelLengths, preferred } from './network-routing-quality.js';
import { type OptimizedNetworkDrawing } from './network-routing-optimization.js';
import { type TreeGeometry } from './network-tree-geometry.js';
import { scoreTreeChange } from './network-tree-score.js';
import { trunkQuality, compareTrunks } from './network-trunk-quality.js';

/** One candidate per explicit arrangement. Never regenerate all routes just to
 * remove a single crossing in an otherwise continuous pair of main rails. */
export function refineLocalCandidates(best: OptimizedNetworkDrawing, geometry: TreeGeometry, source: NetworkProject) {
  const raw = best.drawing,
    { project } = raw;
  if (
    !best.metrics.valid ||
    !raw.netByConnection ||
    source.layout.probes?.length ||
    source.layout.routes.some((r) => r.mode === 'manual') ||
    project.design.connections.some((e) => e.kind !== 'ideal')
  )
    return best;
  const rails = compactParallelRails(raw, geometry);
  // A cosmetic short step must fit the existing 16-trial mixed-layout budget.
  if (!rails && best.trials >= 16) return best;
  const paths = rails?.paths ?? localShortStep(raw, geometry, best.labelOffsets);
  if (!paths) return best;
  const layout = rails?.project ?? project;
  const decision = compareTrunks(trunkQuality(raw), trunkQuality({ project: layout, paths }));
  if (!decision.allow || (rails && !decision.regular)) return best;
  const drawing = changedDrawing(raw, layout, paths);
  if (!drawing) return best;
  const trials = best.trials + 1,
    metrics = scoreTreeChange(raw, best.metrics, drawing, geometry);
  const trial = { ...best, drawing, metrics, trials, method: best.method + (rails ? ':rails' : ':step') };
  return metrics.valid &&
    preferred(best, trial, source, geometry, parallelLengths(raw.tracks), rails ? 'grouped' : 'fixed', true, decision)
    ? trial
    : { ...best, trials };
}

import type { MappingPlan, NativeComponent } from './hopsan-types.js';

// Only two passive meters, each with a prescribed pressure at its other end.
export function coupleFixedHeadMeters(
  components: NativeComponent[],
  connections: MappingPlan['connections'][number][],
  controls: MappingPlan['controls'][number][],
  numerical: ReadonlyMap<string, string>,
  approximations: MappingPlan['approximations'][number][],
) {
  const byId = new Map(components.map((c) => [c.id, c]));
  const links = new Map<string, { port: string; peer: NativeComponent; other: string }[]>();
  function index(id: string, port: string, peer: string, other: string) {
    const target = byId.get(peer);
    if (!target) return;
    const list = links.get(id) ?? [];
    list.push({ port, peer: target, other });
    links.set(id, list);
  }
  for (const [a, pa, b, pb] of connections) {
    index(a, pa, b, pb);
    index(b, pb, a, pa);
  }
  for (const [i, node] of components.entries()) {
    if (!['HydraulicVolumeMultiPort', 'HydraulicTeachingMotorVolume'].includes(node.type)) continue;
    const ends = links.get(node.id);
    const initial = node.start[0]?.[2];
    if (ends?.length !== 2 || initial === undefined || initial < 0) continue;
    const legs = ends.flatMap(({ port, peer, other }) => {
      if (port !== 'P1') return [];
      const regulator = peer.type === 'HydraulicTeachingReducer' && peer.constants.meterSide === 0 && other === 'A';
      const meter = peer.type === 'HydraulicTurbulentOrifice';
      if (
        !regulator &&
        (!['P1', 'P2'].includes(other) ||
          (!meter && (peer.type !== 'HydraulicTeachingRestriction' || peer.inputs.Aforward !== 0)))
      )
        return [];
      const key = regulator ? 'meterArea' : meter ? 'A' : 'Abase';
      const control = controls.findIndex((c) => c.ref.component === peer.id && c.ref.port === key);
      const far = links.get(peer.id)?.find((c) => c.port === (regulator ? 'P' : other === 'P1' ? 'P2' : 'P1'));
      const drain = links.get(peer.id)?.find((c) => c.port === 'Y')?.peer;
      if (regulator && drain?.type !== 'HydraulicMultiPressureSourceC') return [];
      if (control < 0 || far?.peer.type !== 'HydraulicMultiPressureSourceC') return [];
      const head = far.peer.inputs.p;
      if (head === undefined || head < 0) return [];
      return [{ peer, key, control, head, meter, regulator, drain, reverseIn: other === 'P1' }];
    });
    if (legs.length !== 2) continue;
    const net = numerical.get(node.id);
    const constants: Record<string, number> = {
      initial,
      compliance: net === undefined ? node.inputs.V! / node.inputs.Beta_e! : 0,
    };
    const inputs: Record<string, number> = {};
    const commonFlow = net !== undefined && legs.every((leg) => leg.meter);
    if (commonFlow) constants.commonFlow = 1;
    for (const [j, leg] of legs.entries()) {
      const n = String(j + 1),
        params = leg.peer.inputs;
      constants['head' + n] = leg.head;
      constants['gain' + n] = leg.regulator
        ? leg.peer.constants.meterGain!
        : params[leg.meter ? 'C_q' : 'Cq']! * Math.sqrt(2 / params.rho!);
      if (leg.regulator) {
        constants['regGain' + n] = params.Cq! * Math.sqrt(2 / params.rho!);
        constants['mainArea' + n] = params.area!;
        constants['returnArea' + n] = params.reverseArea!;
        constants['returnCrack' + n] = params.crack!;
        constants['setting' + n] = params.setting!;
        constants['band' + n] = params.band!;
        constants['drain' + n] = leg.drain!.inputs.p!;
      }
      constants['bypass' + n] = params.Areverse ?? 0;
      constants['crack' + n] = params.pReverse ?? 0;
      constants['reverseIn' + n] = Number(leg.reverseIn);
      inputs['area' + n] = params[leg.key]!;
      controls[leg.control] = { ...controls[leg.control]!, ref: { component: node.id, port: 'area' + n } };
      if (commonFlow) {
        const index = components.findIndex((c) => c.id === leg.peer.id);
        components[index] = {
          id: leg.peer.id,
          type: 'HydraulicTeachingSeriesMeterFace',
          inputs: {},
          constants: {},
          start: [],
        };
        connections.push([node.id, 'flow' + n, leg.peer.id, 'throughFlow']);
      } else connections.push([node.id, 'command' + n, leg.peer.id, leg.key]);
    }
    components[i] = { id: node.id, type: 'HydraulicTeachingMeterJunction', constants, inputs, start: [] };
    const approximate = approximations.findIndex((a) => a.netId === net && a.kind === 'numerical-compliance');
    if (approximate >= 0) approximations.splice(approximate, 1);
  }
}

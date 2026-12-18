import assert from 'node:assert/strict';
import { initialNetworkControls, networkModelSetVersion } from '@hyd/domain';
import { networkResultView } from '@hyd/engineering';
import { coupledGraph } from '../E04C/graphs.mjs';
export const good = result => { assert.ok(result.ok, JSON.stringify(result)); return result.value; };
export function captureFixture(count=21, {dropped=0, values=Array.from({length:count},(_,i)=>0.1+i/1000), unknown=[]}={}) {
  const document=coupledGraph([{kind:'cylinder'}]);
  const controls=initialNetworkControls(document);
  const samples=values.map((value,i)=>({identity:{documentSessionId:'s09-doc',physicsRevision:2,simulationSessionId:'s09-run',tick:i+1,timeS:(i+1)*.01,controlSequence:i<Math.floor(count/2)?0:1,requestSequence:i+1},
    clock:{advanceIntervalS:.01,nativeStepS:.000025},solver:{id:'hopsan',version:'2.24.4.20260918.1254',modelSetVersion:networkModelSetVersion(document.design.components)},source:'kernel',initialization:'transient',appliedControls:controls,
    states:[{componentId:'unit1',kind:'cylinder',positionM:value,velocityMPerS:.01},{componentId:'valve1',kind:'valve',effectivePositionId:'extend',spoolPositionM:.0003}],
    readings:unknown.includes(i)?[]:[{location:{kind:'port',componentId:'unit1',portId:'A'},quantity:'pressure',unit:'Pa',value:{kind:'known',value:1e6+i*1e4}},{location:{kind:'port',componentId:'unit1',portId:'B'},quantity:'pressure',unit:'Pa',value:{kind:'known',value:1e5}}],diagnostics:[]}));
  const point=samples.at(-1), view=good(networkResultView(document,point,point.identity));
  return {format:'HydraulicNetworkExport',version:1,snapshotId:'s09-fixture',capturedAt:'2026-10-25T06:00:00.000Z',appVersion:'0.9.0-e06',sourceIdentity:point.identity,selection:'current',view,samples,record:{mode:'paged',count,samplesDropped:dropped,samplesTruncated:dropped>0,capacity:2000}};
}
export const requestFor = (capture, extra={}) => ({target:{objectKind:'component',objectId:'unit1',field:'position'},fromS:capture.samples[0].identity.timeS,toS:capture.samples.at(-1).identity.timeS,maximumPoints:2000,relativeTolerance:.005,samplesPerFile:200,scope:'curve',keys:[],...extra});
// Independent CSV reader: handles quotes/newlines rather than relying on the product writer.
export function csvRows(text) {
  const rows=[];let row=[],cell='',quoted=false;
  for(let i=text.charCodeAt(0)===0xfeff?1:0;i<text.length;i++) {
    const c=text[i];
    if(c==='"') {if(quoted && text[i+1]==='"') {cell+='"';i++;} else quoted=!quoted;}
    else if(c===',' && !quoted) {row.push(cell);cell='';}
    else if(c==='\n' && !quoted) {row.push(cell.replace(/\r$/,''));rows.push(row);row=[];cell='';}
    else cell+=c;
  }
  assert.ok(!quoted);return rows;
}

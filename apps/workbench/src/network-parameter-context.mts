import { networkDrawingScale, type NetworkProject } from '@hyd/domain';
import type { NetworkDraftSession } from '@hyd/application';
import { componentEditingPolicy } from './network-component-editing.mjs';
import { componentTeachingReference } from './network-teaching-demo.mjs';

function inspect(editor: NetworkDraftSession, componentId: string | undefined) {
  const project = editor.document;
  const component = componentId ? project.design.components.find((part) => part.id === componentId) : undefined;
  const initial = component && project.design.initialConditions.find((entry) => entry.componentId === component.id);
  const placement = component && project.layout.components.find((entry) => entry.componentId === component.id);
  const teachingReference = component && componentTeachingReference(project, component);
  const reference =
    component && componentEditingPolicy(component.typeId).projectPressureReference
      ? project.design.pressureReference
      : undefined;
  const { parameterRules, ...fields } = component ?? {};
  return {
    sessionId: editor.documentSessionId,
    component,
    initial,
    teachingReference,
    drawingScale: component && placement ? networkDrawingScale(component, placement) : undefined,
    // Project commits parse a new immutable tree, even when only the viewport changed.
    fieldValues: JSON.stringify([fields, initial]),
    rules: JSON.stringify(parameterRules ?? []),
    detailValues: JSON.stringify([reference, project.design.fluid.densityKgPerM3, teachingReference]),
  };
}

/** Both editors follow the same selected model and initial values. Locks and drawing size update in place. */
export function createParameterRefresh() {
  let owner: NetworkDraftSession | undefined;
  let document: NetworkProject | undefined;
  let previous: ReturnType<typeof inspect> | undefined;
  return (editor: NetworkDraftSession, componentId: string | undefined) => {
    const sameSelection = owner === editor && previous?.component?.id === componentId;
    const current = previous && sameSelection && document === editor.document ? previous : inspect(editor, componentId);
    const update = {
      current,
      fieldsChanged: !sameSelection || current.fieldValues !== previous?.fieldValues,
      detailsChanged: current.detailValues !== previous?.detailValues,
      locksChanged: current.rules !== previous?.rules,
      scaleChanged: current.drawingScale !== previous?.drawingScale,
    };
    owner = editor;
    document = editor.document;
    previous = current;
    return update;
  };
}
export type ParameterRefresh = ReturnType<ReturnType<typeof createParameterRefresh>>;

import type {ToolStep} from '../rows.ts';

export type WidgetResult = {id: string; title: string};

function receipt(value: unknown): WidgetResult[] {
  const details = value as Record<string, unknown> | undefined;
  if (details?.kind !== 'widget' || typeof details.widgetId !== 'string' || !details.widgetId || typeof details.title !== 'string') return [];
  return [{id: details.widgetId, title: details.title}];
}

/** Only an Aux receipt points to a saved widget. Never build one from markdown or tool arguments. */
export function widgetResults(step: ToolStep): WidgetResult[] {
  if (step.state !== 'done') return [];
  const details = step.result?.details;
  if (step.name === 'widget' || step.name === 'mcp__aux__widget') return receipt(details);
  if (step.name === 'tool_call' && Array.isArray(details?.results)) {
    return details.results.flatMap(result => result?.name === 'widget' && !result.isError ? receipt(result.details) : []);
  }
  return [];
}

/** A create → test → edit sequence represents one widget, using the most recent title. */
export function uniqueWidgets(results: WidgetResult[]): WidgetResult[] {
  return [...new Map(results.map(result => [result.id, result])).values()];
}

import { drawio } from '../testing.js';

/** The diagram `aws-viz init` creates: a client, an HTTP route, a function and a table. */
export const STARTER_DIAGRAM = drawio({
  id: 'starter',
  name: 'API',
  shapes: [
    { id: 'client', type: 'client', label: '', x: 40, y: 120, style: 'html=1;verticalLabelPosition=bottom;verticalAlign=top;fillColor=#232F3E;strokeColor=none;' },
    { id: 'route', type: 'endpoint', label: 'GET /items', x: 200, y: 120, style: 'html=1;verticalLabelPosition=bottom;verticalAlign=top;fillColor=#5A30B5;strokeColor=none;' },
    { id: 'fn', type: 'function', label: 'Get Items', x: 360, y: 120, style: 'html=1;verticalLabelPosition=bottom;verticalAlign=top;fillColor=#D05C17;strokeColor=none;' },
    { id: 'table', type: 'table', label: 'Items', x: 520, y: 120, style: 'html=1;verticalLabelPosition=bottom;verticalAlign=top;fillColor=#3334B9;strokeColor=none;' },
  ],
  edges: [
    { id: 'e1', from: 'client', to: 'route' },
    { id: 'e2', from: 'route', to: 'fn' },
    { id: 'e3', from: 'fn', to: 'table', label: 'read' },
  ],
}).replace(/></g, '>\n<') + '\n';

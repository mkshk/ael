// The run's workflow as a graph (React Flow), with each node's state from the engine.
// Read-only: nodes cannot be moved or connected. A click (or Enter on a focused node)
// selects it for the inspector. The Steps tab offers the same nodes as a table.
import {
  Background,
  BackgroundVariant,
  Controls,
  Handle,
  MarkerType,
  Position,
  ReactFlow,
  useReactFlow,
  type Edge,
  type Node,
  type NodeProps,
} from '@xyflow/react';
import { useEffect, useMemo, useRef, type RefObject } from 'react';
import type { GraphNode, WorkflowGraph } from '../../../shared/views';
import { EffectBadge } from '../components/effect-badge';
import { StateIcon, STATE_STYLE } from '../components/status-badge';
import { ToolIcon } from '../components/tool-icon';
import { t, tDynamic } from '../i18n';
import { cn } from '../lib/cn';
import { layoutGraph, type LaneBox, type NodeStatus } from './layout';

type StepData = { node: GraphNode; status: NodeStatus | undefined; icon: string | undefined };
type ContainerData = { node: GraphNode; status: NodeStatus | undefined; lanes: LaneBox[] };

const stateText: Record<string, string> = {
  neutral: 'text-fg-subtle',
  accent: 'text-accent-text',
  warning: 'text-warning',
  success: 'text-success',
  danger: 'text-danger',
  info: 'text-info',
  violet: 'text-violet',
};

function StateMark({ status }: { status: NodeStatus | undefined }): React.JSX.Element {
  const state = status?.state ?? 'pending';
  return (
    <span className={cn('inline-flex items-center', stateText[STATE_STYLE[state].tone])}>
      <StateIcon state={state} className="size-4" />
      <span className="sr-only">{t(`state.${state}`)}</span>
    </span>
  );
}

function StepNode({ data, selected }: NodeProps<Node<StepData>>): React.JSX.Element {
  const { node, status, icon } = data;
  const state = status?.state ?? 'pending';
  const subtitle = node.call ? node.call.name : tDynamic(`kind.${node.kind}`, node.kind);
  return (
    <div
      data-testid={`graph-node-${node.id}`}
      data-state={state}
      className={cn(
        'flex h-full w-full flex-col justify-center gap-1.5 rounded-lg border bg-canvas px-3 shadow-sm transition-colors',
        state === 'waiting' ? 'border-warning' : state === 'failed' ? 'border-danger' : 'border-line-strong',
        selected && 'outline-2 outline-offset-2 outline-accent',
        // not dimmed with opacity, which would take the text below WCAG's contrast; a dashed border says it did not run
        (state === 'skipped' || state === 'pending') && 'border-dashed',
      )}
    >
      <Handle type="target" position={Position.Left} isConnectable={false} className="!size-1.5 !border-0 !bg-line-strong" />
      <div className="flex min-w-0 items-center gap-2">
        <ToolIcon name={node.call?.type === 'workflow' ? 'workflow' : icon} className="shrink-0 text-fg-muted" />
        <span className="min-w-0 flex-1 truncate font-medium">{node.id}</span>
        <StateMark status={status} />
      </div>
      <div className="flex min-w-0 items-center gap-2">
        <span className="min-w-0 flex-1 truncate font-mono text-xs text-fg-muted">{subtitle}</span>
        {node.effect && node.kind === 'step' && <EffectBadge effect={node.effect} />}
      </div>
      <Handle type="source" position={Position.Right} isConnectable={false} className="!size-1.5 !border-0 !bg-line-strong" />
    </div>
  );
}

function ContainerNode({ data, selected }: NodeProps<Node<ContainerData>>): React.JSX.Element {
  const { node, status, lanes } = data;
  const title = node.kind === 'foreach' && node.var ? `${t('kind.foreach')} ${node.var} in` : tDynamic(`kind.${node.kind}`, node.kind);
  return (
    <div
      data-testid={`graph-node-${node.id}`}
      data-state={status?.state ?? 'pending'}
      className={cn('relative h-full w-full rounded-xl border border-dashed border-line-strong bg-panel/60', selected && 'outline-2 outline-offset-2 outline-accent')}
    >
      <Handle type="target" position={Position.Left} isConnectable={false} className="!size-1.5 !border-0 !bg-line-strong" />
      <div className="flex h-10 items-center gap-2 px-3">
        <span className="shrink-0 text-sm font-semibold">{title}</span>
        {node.expr && <code className="min-w-0 flex-1 truncate text-xs text-fg-muted">{node.expr}</code>}
        <StateMark status={status} />
      </div>
      {lanes.map((lane, i) => (
        <div
          key={lane.label}
          className={cn('absolute right-0 left-0 px-3', i > 0 && 'border-t border-dashed border-line')}
          style={{ top: lane.y - (i > 0 ? 6 : 0), height: lane.height }}
        >
          <span className="text-xs font-medium tracking-wide text-fg-subtle uppercase">{tDynamic(`lane.${lane.label}`, lane.label)}</span>
        </div>
      ))}
      <Handle type="source" position={Position.Right} isConnectable={false} className="!size-1.5 !border-0 !bg-line-strong" />
    </div>
  );
}

const nodeTypes = { step: StepNode, container: ContainerNode };

// React Flow 13 reads a bare number as pixels (0.15 would be no padding at all).
const FIT = { padding: 32, maxZoom: 1 } as const;

/** Fits the graph into view whenever its panel changes size or the graph changes. */
function FitOnResize({ target, layoutKey }: { target: RefObject<HTMLDivElement | null>; layoutKey: unknown }): null {
  const { fitView } = useReactFlow();
  useEffect(() => {
    const element = target.current;
    if (!element) return;
    let frame = 0;
    const fit = (): void => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => void fitView(FIT));
    };
    const observer = new ResizeObserver(fit);
    observer.observe(element);
    fit();
    return () => {
      cancelAnimationFrame(frame);
      observer.disconnect();
    };
  }, [target, layoutKey, fitView]);
  return null;
}

export function RunGraph({
  graph,
  statuses,
  icons,
  selected,
  onSelect,
}: {
  graph: WorkflowGraph;
  statuses: Map<string, NodeStatus>;
  icons: Map<string, string>;
  selected: string | null;
  onSelect: (key: string | null) => void;
}): React.JSX.Element {
  const layout = useMemo(() => layoutGraph(graph.nodes), [graph]);
  const wrapper = useRef<HTMLDivElement>(null);
  const nodes = useMemo<Node[]>(
    () =>
      layout.nodes.map((p) => {
        const base = {
          id: p.key,
          position: { x: p.x, y: p.y },
          width: p.width,
          height: p.height,
          style: { width: p.width, height: p.height },
          draggable: false,
          connectable: false,
          selected: p.key === selected,
          ariaLabel: `${p.node.id}: ${t(`state.${statuses.get(p.key)?.state ?? 'pending'}`)}`,
          ...(p.parentKey !== undefined ? { parentId: p.parentKey } : {}),
        };
        if (p.lanes) return { ...base, type: 'container', data: { node: p.node, status: statuses.get(p.key), lanes: p.lanes } };
        return { ...base, type: 'step', data: { node: p.node, status: statuses.get(p.key), icon: p.node.call ? icons.get(p.node.call.name) : undefined } };
      }),
    [layout, statuses, icons, selected],
  );
  const edges = useMemo<Edge[]>(
    () =>
      layout.edges.map((e) => ({
        id: e.key,
        source: e.source,
        target: e.target,
        type: 'smoothstep',
        focusable: false,
        selectable: false,
        markerEnd: { type: MarkerType.ArrowClosed, width: 16, height: 16 },
        ...(e.kind === 'order' ? { style: { strokeDasharray: '4 4' } } : {}),
      })),
    [layout],
  );
  return (
    <div ref={wrapper} className="absolute inset-0" data-testid="run-graph">
      <ReactFlow
        aria-label={t('run.graph.label', { workflow: graph.workflow })}
        nodes={nodes}
        edges={edges}
        nodeTypes={nodeTypes}
        nodesDraggable={false}
        nodesConnectable={false}
        elementsSelectable
        onNodeClick={(_, node) => onSelect(node.id)}
        onPaneClick={() => onSelect(null)}
        fitView
        fitViewOptions={FIT}
        minZoom={0.25}
        maxZoom={1.5}
        // MIT-licensed; the attribution link is credited in Settings > About instead
        // (links out of the app cannot open).
        proOptions={{ hideAttribution: true }}
      >
        <FitOnResize target={wrapper} layoutKey={layout} />
        <Background variant={BackgroundVariant.Dots} gap={16} size={1} />
        <Controls showInteractive={false} position="bottom-left" />
      </ReactFlow>
    </div>
  );
}

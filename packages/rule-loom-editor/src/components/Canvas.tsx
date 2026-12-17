import React, { useState, useRef, useEffect, useCallback } from "react";
import clsx from "clsx";
import { useFlowStore } from "../state/flowStore";
import { useAppStore } from "../state/appStore";
import { useCatalogStore } from "../state/catalogStore";
import { buildGraph } from "../utils/graph";
import { getNodeColor } from "../styles/palette";
import { Connector, Edge, Node } from "../types";
import { validateApp } from "../utils/validation";
import { buildConnectorsForNode } from "../utils/connectors";
import type { ComponentRegistry } from "../utils/componentRegistry";

const NODE_WIDTH = 180;
const NODE_MAX_WIDTH = 360;
const NODE_CHAR_PX = 8;
const CANVAS_PADDING = 800;
const NODE_MIN_HEIGHT = 80;
const CONNECTOR_COLORS = ["#7dd3fc", "#fbbf24", "#a78bfa", "#34d399", "#f87171", "#38bdf8"];

const Canvas: React.FC<{ registry?: ComponentRegistry }> = ({ registry }) => {
  const app = useAppStore((s) => s.app);
  const mode = useFlowStore((s) => s.activeMode);
  const activeFlowIdx = useFlowStore((s) => s.activeFlowId);
  const activeClosureIdx = useFlowStore((s) => s.activeClosureId);
  const flow = mode === "flow" ? app.flows[activeFlowIdx] ?? app.flows[0] : app.closures[activeClosureIdx] ?? app.closures[0];
  const { nodes, edges } = React.useMemo(
    () => flow ? buildGraph(flow, mode === "flow" ? app.inputs : []) : { nodes: [], edges: [] as Edge[] },
    [flow, mode, app.inputs],
  );
  const selection = useFlowStore((s) => s.selection.nodeId);
  const selectNode = useFlowStore((s) => s.selectNode);
  const updateNodeUi = useAppStore((s) => s.updateNodeUi);
  const attachCallChain = useAppStore((s) => s.attachCallChain);
  const attachFlowStepsChain = useAppStore((s) => s.attachFlowStepsChain);
  const moveStepChainAfter = useAppStore((s) => s.moveStepChainAfter);
  const removeConnection = useAppStore((s) => s.removeConnection);
  const deleteNode = useAppStore((s) => s.deleteNode);
  const addNote = useAppStore((s) => s.addNote);
  const updateNote = useAppStore((s) => s.updateNote);
  const deleteNote = useAppStore((s) => s.deleteNote);
  const closuresMeta = useCatalogStore((s) => s.closuresMeta);
  const inputsMeta = useCatalogStore((s) => s.inputsMeta);
  const pluginValidators = React.useMemo(() => registry?.extensions("validator").map((entry) => entry.value) ?? [], [registry]);
  const validation = React.useMemo(() => validateApp(app, { closuresMeta, inputsMeta }, pluginValidators), [app, closuresMeta, inputsMeta, pluginValidators]);
  const overlays = React.useMemo(() => registry?.extensions("canvasOverlay") ?? [], [registry]);

  const [pan, setPan] = useState({ x: -900, y: -900 });
  const [scale, setScale] = useState(1);
  const [ghost, setGhost] = useState<{ fromX: number; fromY: number; toX: number; toY: number; color: string } | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const errorTimer = useRef<number | null>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  const dragRef = useRef<{ id: string; offsetX: number; offsetY: number } | null>(null);
  const noteDragRef = useRef<{ id: string; offsetX: number; offsetY: number } | null>(null);
  const panningRef = useRef<{ startX: number; startY: number; panX: number; panY: number } | null>(null);
  const linkRef = useRef<{ fromId: string; connectorId: string; color: string }>({ fromId: "", connectorId: "", color: "" });

  const showError = useCallback((msg: string) => {
    setErrorMsg(msg);
    if (errorTimer.current) {
      window.clearTimeout(errorTimer.current);
    }
    errorTimer.current = window.setTimeout(() => setErrorMsg(null), 2500);
  }, []);

  const handleResult = (res: any) => {
    if (res && typeof res === "object" && "ok" in res && !res.ok && "error" in res) {
      showError(res.error as string);
    }
  };

  const worldPos = (clientX: number, clientY: number) => {
    const rect = containerRef.current?.getBoundingClientRect();
    if (!rect) return { x: 0, y: 0 };
    return {
      x: (clientX - rect.left - pan.x) / scale - offsetX,
      y: (clientY - rect.top - pan.y) / scale - offsetY
    };
  };

  const onMouseDown = (e: React.MouseEvent<HTMLDivElement>) => {
    // pan when background drag (no node)
    if ((e.target as HTMLElement).dataset.nodeId) return;
    if ((e.target as HTMLElement).closest("[data-note-id]")) return;
    panningRef.current = { startX: e.clientX, startY: e.clientY, panX: pan.x, panY: pan.y };
  };

  const onMouseMove = (e: React.MouseEvent<HTMLDivElement>) => {
    if (noteDragRef.current && flow) {
      const { id, offsetX, offsetY } = noteDragRef.current;
      const wp = worldPos(e.clientX, e.clientY);
      updateNote(flow.name, id, { x: wp.x - offsetX, y: wp.y - offsetY });
      return;
    }
    if (dragRef.current) {
      const { id, offsetX, offsetY } = dragRef.current;
      const wp = worldPos(e.clientX, e.clientY);
      const x = wp.x - offsetX;
      const y = wp.y - offsetY;
      updateNodeUi(flow.name, id, { x, y });
      return;
    }
    if (linkRef.current.fromId) {
      const wp = worldPos(e.clientX, e.clientY);
      setGhost((g) => (g ? { ...g, toX: wp.x + offsetX, toY: wp.y + offsetY } : g));
    }
    if (panningRef.current) {
      const dX = e.clientX - panningRef.current.startX;
      const dY = e.clientY - panningRef.current.startY;
      setPan(clampPan({ x: panningRef.current.panX + dX, y: panningRef.current.panY + dY }));
    }
  };

  const onMouseUp = () => {
    dragRef.current = null;
    noteDragRef.current = null;
    panningRef.current = null;
    linkRef.current = { fromId: "", connectorId: "", color: "" };
    setGhost(null);
  };

  const widthByNode: Record<string, number> = {};
  nodes.forEach((n) => {
    const len = (n.label ?? "").length;
    widthByNode[n.id] = Math.min(NODE_MAX_WIDTH, Math.max(NODE_WIDTH, 32 + len * NODE_CHAR_PX));
  });

  const minX = Math.min(0, ...nodes.map((n) => n.x - 40));
  const minY = Math.min(0, ...nodes.map((n) => n.y - 40));
  const offsetX = -minX;
  const offsetY = -minY;
  const width = Math.max(...nodes.map((n) => n.x + (widthByNode[n.id] ?? NODE_WIDTH)), 1200) + offsetX + CANVAS_PADDING;
  const height = Math.max(...nodes.map((n) => n.y + NODE_MIN_HEIGHT), 720) + offsetY + CANVAS_PADDING;
  const notes = flow?.$meta?.notes ?? [];

  const connectorsByNode: Record<string, Connector[]> = {};
  nodes.forEach((n) => {
    connectorsByNode[n.id] = buildConnectorsForNode(n, closuresMeta[n.data?.closureName ?? ""]);
  });

  const fitGraph = useCallback(() => {
    const viewportW = containerRef.current?.clientWidth ?? 0;
    const viewportH = containerRef.current?.clientHeight ?? 0;
    if (!viewportW || !viewportH || nodes.length === 0) return;
    const left = Math.min(...nodes.map((node) => node.x + offsetX));
    const top = Math.min(...nodes.map((node) => node.y + offsetY));
    const right = Math.max(...nodes.map((node) => node.x + offsetX + (widthByNode[node.id] ?? NODE_WIDTH)));
    const bottom = Math.max(...nodes.map((node) => (
      node.y + offsetY + Math.max(NODE_MIN_HEIGHT, 60 + (connectorsByNode[node.id]?.length ?? 0) * 28)
    )));
    const padding = 40;
    const contentW = Math.max(1, right - left);
    const contentH = Math.max(1, bottom - top);
    const nextScale = Math.min(1, Math.max(0.25, Math.min(
      (viewportW - padding * 2) / contentW,
      (viewportH - padding * 2) / contentH,
    )));
    setScale(nextScale);
    setPan({
      x: padding - left * nextScale,
      y: padding - top * nextScale,
    });
  }, [nodes, offsetX, offsetY, widthByNode, connectorsByNode]);

  const flowLayoutKey = `${mode}:${flow?.$meta?.id ?? flow?.name ?? "empty"}`;
  useEffect(() => {
    const frame = window.requestAnimationFrame(fitGraph);
    return () => window.cancelAnimationFrame(frame);
    // Fit only when the selected YAML document changes, not after manual node moves.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [flowLayoutKey]);

  const previousGraph = useRef<{ key: string; ids: Set<string> }>();
  useEffect(() => {
    const previous = previousGraph.current;
    previousGraph.current = { key: flowLayoutKey, ids: new Set(nodes.map((node) => node.id)) };
    const viewport = containerRef.current;
    if (!viewport || previous?.key !== flowLayoutKey) return;
    const addedOutsideViewport = nodes.some((node) => {
      if (previous.ids.has(node.id)) return false;
      const left = (node.x + offsetX) * scale + pan.x;
      const top = (node.y + offsetY) * scale + pan.y;
      const right = left + (widthByNode[node.id] ?? NODE_WIDTH) * scale;
      const bottom = top + Math.max(NODE_MIN_HEIGHT, 60 + (connectorsByNode[node.id]?.length ?? 0) * 28) * scale;
      return left < 16 || top < 40 || right > viewport.clientWidth - 16 || bottom > viewport.clientHeight - 16;
    });
    if (addedOutsideViewport) fitGraph();
  }, [flowLayoutKey, nodes, pan, scale, offsetX, offsetY, widthByNode, connectorsByNode, fitGraph]);

  const addNoteAtViewportCenter = () => {
    if (!flow) return;
    const rect = containerRef.current?.getBoundingClientRect();
    const centerX = rect ? rect.left + rect.width / 2 : 0;
    const centerY = rect ? rect.top + rect.height / 2 : 0;
    const pos = worldPos(centerX, centerY);
    addNote(flow.name, { x: pos.x - 90, y: pos.y - 60, text: "" });
  };

  function clampPan(next: { x: number; y: number }, customScale?: number) {
    const viewportW = containerRef.current?.clientWidth ?? 0;
    const viewportH = containerRef.current?.clientHeight ?? 0;
    const canvasW = width * (customScale ?? scale);
    const canvasH = height * (customScale ?? scale);
    const minPx = Math.min(0, viewportW - canvasW);
    const minPy = Math.min(0, viewportH - canvasH);
    return {
      x: Math.min(20, Math.max(minPx, next.x)),
      y: Math.min(20, Math.max(minPy, next.y))
    };
  }

  const onWheel = (e: React.WheelEvent<HTMLDivElement>) => {
    e.preventDefault();
    const rect = containerRef.current?.getBoundingClientRect();
    if (!rect) return;
    const mouseX = e.clientX - rect.left;
    const mouseY = e.clientY - rect.top;
    const worldX = (mouseX - pan.x) / scale;
    const worldY = (mouseY - pan.y) / scale;
    const factor = Math.exp(-e.deltaY * 0.001);
    const nextScale = Math.min(2.5, Math.max(0.25, scale * factor));
    const nextPan = clampPan({ x: mouseX - worldX * nextScale, y: mouseY - worldY * nextScale }, nextScale);
    setScale(nextScale);
    setPan(nextPan);
  };

  useEffect(() => {
    setPan((p) => clampPan(p));
  }, [width, height]);

  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.isComposing || (e.key !== "Delete" && e.key !== "Backspace")) return;
      if (e.target instanceof Element && e.target.closest(
        'input, textarea, select, button, [contenteditable], [role="textbox"], [role="combobox"]',
      )) return;
      const currentSelection = useFlowStore.getState().selection.nodeId;
      const flowName =
        mode === "flow"
          ? app.flows[useFlowStore.getState().activeFlowId]?.name ?? app.flows[0]?.name
          : app.closures[useFlowStore.getState().activeClosureId]?.name ?? app.closures[0]?.name;
      if (!currentSelection || !flowName) return;
      e.preventDefault();
      const res = deleteNode(flowName, currentSelection);
      if (!res.ok) showError(res.error);
      else selectNode(null);
    };
    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  }, [app.flows, app.closures, mode, deleteNode, selectNode, showError]);

  return (
    <div
      className="panel"
      ref={containerRef}
      style={{ position: "relative", height: "100%", minHeight: 0, overflow: "hidden", backgroundSize: "var(--grid-size) var(--grid-size)", backgroundImage:
        "linear-gradient(var(--panel-border) 1px, transparent 1px), linear-gradient(90deg, var(--panel-border) 1px, transparent 1px)" }}
      onWheel={onWheel}
      onMouseDown={onMouseDown}
      onMouseMove={onMouseMove}
      onMouseUp={onMouseUp}
      data-canvas
    >
      <div style={{ position: "absolute", inset: 0, transform: `translate(${pan.x}px, ${pan.y}px) scale(${scale})`, transformOrigin: "0 0" }}>
        <svg width={width} height={height} style={{ position: "absolute", inset: 0, pointerEvents: "auto" }}>
          <defs>
            {CONNECTOR_COLORS.map((c, i) => (
              <marker key={i} id={`arrow-color-${i}`} viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
                <path d="M 0 0 L 10 5 L 0 10 z" fill={c} />
              </marker>
            ))}
          </defs>
          {edges.map((edge) => (
            <EdgeLine
              key={edge.id}
              edge={edge}
              nodes={nodes}
              connectorsByNode={connectorsByNode}
              widthByNode={widthByNode}
              offset={{ x: offsetX, y: offsetY }}
              selected={selection === edge.from || selection === edge.to}
              onDelete={() => {
                if (!flow) return;
                const res = removeConnection(flow.name, edge.from, edge.to, edge.label);
                if (!res.ok) showError(res.error);
              }}
            />
          ))}
          {ghost && (
            <path
              d={`M ${ghost.fromX} ${ghost.fromY} C ${(ghost.fromX + ghost.toX) / 2} ${ghost.fromY}, ${(ghost.fromX + ghost.toX) / 2} ${ghost.toY}, ${ghost.toX} ${ghost.toY}`}
              stroke={ghost.color}
              strokeWidth={2}
              fill="none"
              markerEnd="url(#arrow-color-0)"
              pointerEvents="none"
            />
          )}
        </svg>
        {nodes.map((node) => {
          const nodeWidth = widthByNode[node.id] ?? NODE_WIDTH;
          const connectors = connectorsByNode[node.id] ?? [];
          const nodeHeight = Math.max(NODE_MIN_HEIGHT, 60 + connectors.length * 28);
          const nodeIssues = validation.byNodeId[node.id] ?? [];
          const hasValidationErrors = nodeIssues.some((issue) => issue.severity === "error");
          return (
            <div
              key={node.id}
              data-node-id={node.id}
              className={clsx("node-card", selection === node.id && "selected", hasValidationErrors && "has-validation-error")}
              title={nodeIssues.map((issue) => issue.message).join("\n") || undefined}
              onMouseDown={(e) => {
                e.stopPropagation();
                const nodeId = node.id;
                if (linkRef.current.fromId) {
                  const fromConnectors = connectorsByNode[linkRef.current.fromId] ?? [];
                  const connector = fromConnectors.find((c) => c.id === linkRef.current.connectorId);
                  if (linkRef.current.connectorId === "next") {
                    handleResult(moveStepChainAfter(flow.name, linkRef.current.fromId, nodeId));
                  } else if (connector?.direction === "dynamic") {
                    handleResult(attachFlowStepsChain(flow.name, linkRef.current.fromId, linkRef.current.connectorId, nodeId));
                  } else {
                    handleResult(attachCallChain(flow.name, linkRef.current.fromId, linkRef.current.connectorId, nodeId));
                  }
                  linkRef.current = { fromId: "", connectorId: "", color: "" };
                  setGhost(null);
                  return;
                }
                selectNode(nodeId ?? null);
                const wp = worldPos(e.clientX, e.clientY);
                dragRef.current = {
                  id: node.id,
                  offsetX: wp.x - node.x,
                  offsetY: wp.y - node.y
                };
              }}
              onMouseUp={(e) => {
                if (!linkRef.current.fromId) return;
                e.stopPropagation();
                const nodeId = node.id;
                if (linkRef.current.connectorId === "next") {
                  handleResult(moveStepChainAfter(flow.name, linkRef.current.fromId, nodeId));
                } else {
                  const fromConnectors = connectorsByNode[linkRef.current.fromId] ?? [];
                  const connector = fromConnectors.find((c) => c.id === linkRef.current.connectorId);
                  if (connector?.direction === "dynamic") {
                    handleResult(attachFlowStepsChain(flow.name, linkRef.current.fromId, linkRef.current.connectorId, nodeId));
                  } else {
                    handleResult(attachCallChain(flow.name, linkRef.current.fromId, linkRef.current.connectorId, nodeId));
                  }
                }
                linkRef.current = { fromId: "", connectorId: "", color: "" };
                setGhost(null);
              }}
              style={{
                position: "absolute",
                left: node.x + offsetX,
                top: node.y + offsetY,
                width: nodeWidth,
                minHeight: nodeHeight,
                borderRadius: 14,
                border: hasValidationErrors ? "1px solid var(--danger)" : "1px solid var(--panel-border)",
                background: "rgba(255,255,255,0.03)",
                boxShadow: hasValidationErrors
                  ? "0 10px 30px rgba(0,0,0,0.25), 0 0 0 2px rgba(248,113,113,0.3)"
                  : "0 10px 30px rgba(0,0,0,0.25)",
                overflow: "visible",
                paddingRight: 10
              }}
            >
              <div style={{ display: "grid", gridTemplateColumns: "auto 1fr auto auto", alignItems: "center", gap: 10, marginBottom: 6 }}>
                <div style={{ width: 12, height: 12, borderRadius: 6, background: getNodeColor(node.kind), boxShadow: `0 0 0 4px ${getNodeColor(node.kind)}22` }} />
                <div
                  style={{
                    fontWeight: 700,
                    minWidth: 0,
                    wordBreak: "break-word",
                    whiteSpace: "normal",
                    lineHeight: 1.25
                  }}
                >
                  {node.label}
                </div>
                {hasValidationErrors && (
                  <span className="validation-dot" title={nodeIssues.map((issue) => issue.message).join("\n")}>
                    !
                  </span>
                )}
                <button
                  className="button tertiary"
                  style={{ padding: "2px 6px", justifySelf: "end", marginRight: -6, marginTop: -4 }}
                  title={node.kind === "input" ? "Delete trigger" : "Delete node"}
                  onClick={(e) => {
                    e.stopPropagation();
                    const res = deleteNode(flow.name, node.id);
                    if (!res.ok) showError(res.error);
                    else selectNode(null);
                  }}
                >
                  ✕
                </button>
              </div>
              {/* connector dots along right edge */}
              <div style={{ position: "absolute", right: -15, top: 40, display: "flex", flexDirection: "column", gap: 14, alignItems: "flex-end" }}>
                {connectors.map((c, idx) => {
                  const color = CONNECTOR_COLORS[idx % CONNECTOR_COLORS.length];
                  const dotY = node.y + offsetY + 40 + idx * 28 + 7;
                  return (
                    <div key={`${c.id}-${idx}`} style={{ display: "flex", alignItems: "center", gap: 6, height: 14 }}>
                      <span style={{ color, fontSize: 12, fontWeight: 600, minWidth: 48, textAlign: "right" }}>{c.label}</span>
                      <div
                        title={`${c.label} (${c.direction})`}
                        style={{
                          width: 14,
                          height: 14,
                          borderRadius: 7,
                          background: color,
                          boxShadow: `0 0 0 4px ${color}33`,
                          cursor: "pointer"
                        }}
                        onMouseDown={(e) => {
                          e.stopPropagation();
                          linkRef.current = { fromId: node.id, connectorId: c.id, color };
                          setGhost({
                            fromX: node.x + offsetX + nodeWidth + 8,
                            fromY: dotY,
                            toX: node.x + offsetX + nodeWidth + 40,
                            toY: dotY,
                            color
                          });
                        }}
                      />
                    </div>
                  );
                })}
              </div>
            </div>
          );
        })}
        {notes.map((note) => (
          <div
            key={note.id}
            data-note-id={note.id}
            className="canvas-note"
            style={{ left: note.x + offsetX, top: note.y + offsetY }}
            onMouseDown={(e) => {
              e.stopPropagation();
              const target = e.target as HTMLElement;
              if (target.closest("[data-note-control]")) return;
              const wp = worldPos(e.clientX, e.clientY);
              noteDragRef.current = { id: note.id, offsetX: wp.x - note.x, offsetY: wp.y - note.y };
            }}
          >
            <div className="canvas-note-header">
              <span>Note</span>
              <button
                className="button tertiary"
                data-note-control
                style={{ padding: "2px 6px" }}
                title="Delete note"
                onClick={(e) => {
                  e.stopPropagation();
                  deleteNote(flow.name, note.id);
                }}
              >
                x
              </button>
            </div>
            <textarea
              data-note-control
              className="canvas-note-text"
              value={note.text}
              placeholder="Write a note"
              onMouseDown={(e) => e.stopPropagation()}
              onChange={(e) => updateNote(flow.name, note.id, { text: e.target.value })}
            />
          </div>
        ))}
      </div>
      <div style={{ position: "absolute", top: 12, left: 12, zIndex: 16, display: "flex", gap: 8 }}>
        <button className="button secondary" style={{ padding: "8px 10px" }} onClick={fitGraph}>
          Fit graph
        </button>
        <button className="button secondary" style={{ padding: "8px 10px" }} onClick={addNoteAtViewportCenter}>
          Add note
        </button>
      </div>
      {errorMsg && (
        <div style={{ position: "absolute", top: 12, right: 16, background: "rgba(248,113,113,0.9)", color: "#fff", padding: "8px 12px", borderRadius: 8, boxShadow: "0 6px 18px rgba(0,0,0,0.3)", zIndex: 20 }}>
          {errorMsg}
        </div>
      )}
      {overlays.map((overlay) => {
        const Overlay = overlay.value as React.ComponentType<any>;
        return (
          <div key={`${overlay.pluginId ?? "plugin"}-${overlay.name}`} style={{ position: "absolute", inset: 0, pointerEvents: "none", zIndex: 18 }}>
            <Overlay app={app} flow={flow} nodes={nodes} edges={edges} validation={validation} />
          </div>
        );
      })}
      <Overview
        width={width}
        height={height}
        nodes={nodes}
        offset={{ x: offsetX, y: offsetY }}
        pan={pan}
        scale={scale}
        containerRef={containerRef}
      />
    </div>
  );
};

const EdgeLine: React.FC<{
  edge: Edge;
  nodes: Node[];
  connectorsByNode: Record<string, Connector[]>;
  widthByNode: Record<string, number>;
  offset: { x: number; y: number };
  selected?: boolean;
  onDelete?: () => void;
}> = ({ edge, nodes, connectorsByNode, widthByNode, offset, selected, onDelete }) => {
  const from = nodes.find((n) => n.id === edge.from);
  const to = nodes.find((n) => n.id === edge.to);
  if (!from || !to) return null;
  const fromConnectors = connectorsByNode[from.id] ?? [];
  const rawConnIdx = fromConnectors.findIndex((c) => c.id === edge.label);
  const connIdx = Math.max(0, rawConnIdx);
  const color = CONNECTOR_COLORS[connIdx % CONNECTOR_COLORS.length];
  const displayLabel = rawConnIdx >= 0 ? fromConnectors[rawConnIdx]?.label : edge.label;
  const startX = from.x + offset.x + (widthByNode[from.id] ?? NODE_WIDTH) + 8;
  const startY = from.y + offset.y + 40 + connIdx * 28 + 7;
  const endHeight = Math.max(NODE_MIN_HEIGHT, 60 + (connectorsByNode[to.id]?.length ?? 0) * 28);
  const endX = to.x + offset.x - 6;
  const endY = to.y + offset.y + endHeight / 2;
  const midX = (startX + endX) / 2;
  return (
    <g
      data-edge-from={edge.from}
      data-edge-to={edge.to}
      data-edge-label={edge.label}
      style={{ pointerEvents: "stroke", cursor: "pointer" }}
      onClick={(e) => {
        e.stopPropagation();
        onDelete?.();
      }}
    >
      <path
        d={`M ${startX} ${startY} C ${midX} ${startY}, ${midX} ${endY}, ${endX} ${endY}`}
        stroke={selected ? "var(--accent-2)" : color}
        strokeWidth={selected ? 3 : 2}
        fill="none"
        markerEnd={`url(#arrow-color-${connIdx % CONNECTOR_COLORS.length})`}
      />
      {displayLabel && (
        <text x={midX} y={(startY + endY) / 2 - 6} fill={color} fontSize={12} textAnchor="middle">
          {displayLabel}
        </text>
      )}
    </g>
  );
};

export default Canvas;

const Overview: React.FC<{
  width: number;
  height: number;
  nodes: Node[];
  offset: { x: number; y: number };
  pan: { x: number; y: number };
  scale: number;
  containerRef: React.RefObject<HTMLDivElement>;
}> = ({ width, height, nodes, offset, pan, scale, containerRef }) => {
  const viewportW = containerRef.current?.clientWidth ?? 0;
  const viewportH = containerRef.current?.clientHeight ?? 0;
  const viewX = (-pan.x) / scale;
  const viewY = (-pan.y) / scale;
  const viewW = viewportW / scale;
  const viewH = viewportH / scale;

  const miniW = 220;
  const miniScale = Math.min(miniW / width, 140 / height);
  const miniH = height * miniScale;

  return (
    <div className="canvas-overview" style={{ position: "absolute", right: 12, bottom: 12, zIndex: 15 }}>
      <div style={{ fontSize: 11, color: "var(--muted)", marginBottom: 6 }}>Overview</div>
      <div
        style={{
          position: "relative",
          width: miniW,
          height: miniH,
          border: "1px solid var(--panel-border)",
          borderRadius: 10,
          background: "rgba(0,0,0,0.35)",
          overflow: "hidden"
        }}
      >
        {nodes.map((n) => (
          <div
            key={n.id}
            style={{
              position: "absolute",
              width: 6,
              height: 6,
              borderRadius: 3,
              background: "var(--accent)",
              left: (n.x + offset.x) * miniScale - 3,
              top: (n.y + offset.y) * miniScale - 3,
              opacity: 0.8
            }}
          />
        ))}
        <div
          style={{
            position: "absolute",
            left: viewX * miniScale,
            top: viewY * miniScale,
            width: viewW * miniScale,
            height: viewH * miniScale,
            border: "1px solid var(--accent)",
            boxShadow: "0 0 0 1px rgba(125,211,252,0.4)",
            pointerEvents: "none"
          }}
        />
      </div>
    </div>
  );
};

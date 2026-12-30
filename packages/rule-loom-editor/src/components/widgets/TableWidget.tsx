import React, { useEffect, useState } from "react";
import { loadDashboardData, type DashboardSourceType } from '../../utils/dashboardDataSource';

type TableData = { columns: string[]; rows: any[] };

const TableWidget: React.FC<{
  title?: string;
  data?: any;
  endpoint?: string;
  sourceType?: DashboardSourceType;
  flowName?: string;
  flowEndpoint?: string;
  flowState?: string;
  resultPath?: string;
  authToken?: string;
  columns?: string;
  timestampColumns?: string;
  refreshIntervalMs?: number;
}> = ({ title, data, endpoint, sourceType, flowName, flowEndpoint, flowState, resultPath, authToken, columns, timestampColumns, refreshIntervalMs }) => {
  const [resolved, setResolved] = useState<TableData | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const fromConfig = toTableData(data, columns);
    const hasRemoteSource = sourceType === 'flow' || sourceType === 'endpoint' || (!sourceType && Boolean(endpoint));
    if (!hasRemoteSource) {
      setResolved(fromConfig);
      setError(null);
      return;
    }
    setResolved(fromConfig);
    setError(null);
    setLoading(true);
    const interval = typeof refreshIntervalMs === 'number' && Number.isFinite(refreshIntervalMs) && refreshIntervalMs > 0
      ? Math.min(2_147_483_647, Math.max(1000, refreshIntervalMs))
      : undefined;

    const load = async () => {
      try {
        const result = await loadDashboardData({ sourceType, data, endpoint, flowName, flowEndpoint, flowState, resultPath, authToken });
        if (cancelled) return;
        setResolved(toTableData(result, columns));
        setError(null);
      } catch (err) {
        if (cancelled) return;
        setError(err instanceof Error ? err.message : 'Failed to fetch');
      } finally {
        if (!cancelled) {
          setLoading(false);
          if (interval !== undefined) timer = setTimeout(load, interval);
        }
      }
    };

    void load();
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [sourceType, endpoint, flowName, flowEndpoint, flowState, resultPath, authToken, data, columns, refreshIntervalMs]);

  const timestamps = new Set(timestampColumns?.split(',').map((column) => column.trim()));

  const parsed = resolved;
  const hasTable =
    parsed && Array.isArray(parsed?.rows) && Array.isArray(parsed?.columns);

  return (
    <div className="panel" style={{ minHeight: 140 }}>
      <div
        style={{
          fontWeight: 700,
          display: "flex",
          justifyContent: "space-between",
          alignItems: "center",
        }}
      >
        <span>{title ?? "Table"}</span>
        {loading && (
          <span style={{ color: "var(--muted)", fontSize: 11 }}>Loading…</span>
        )}
      </div>
      {error && (
        <div style={{ color: "#b00020", fontSize: 12, marginTop: 4 }}>
          Error: {error}
        </div>
      )}
      {hasTable ? (
        <table style={{ width: "100%", fontSize: 12, marginTop: 6 }}>
          <thead>
            <tr>
              {parsed!.columns.map((c: string) => (
                <th
                  key={c}
                  style={{
                    textAlign: "left",
                    paddingBottom: 4,
                    color: "var(--muted)",
                  }}
                >
                  {c}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {parsed!.rows.map((row: any, rIdx: number) => (
              <tr key={rIdx}>
                {parsed!.columns.map((c: string) => (
                  <td
                    key={c}
                    style={{
                      padding: "2px 0",
                      borderBottom: "1px solid var(--panel-border)",
                    }}
                  >
                    {displayCell(row?.[c], timestamps.has(c))}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      ) : (
        <div style={{ color: "var(--muted)", fontSize: 12, marginTop: 6 }}>
          No data yet.
        </div>
      )}
    </div>
  );
};

export default TableWidget;

function toTableData(value: any, columnsCsv?: string): TableData | null {
  const parsed = parseJsonSafe(value);
  if (parsed && Array.isArray(parsed?.rows)) {
    const explicitCols =
      columnsCsv && columnsCsv.trim().length
        ? columnsCsv
            .split(",")
            .map((c) => c.trim())
            .filter(Boolean)
        : null;
    const cols =
      explicitCols ??
      (Array.isArray(parsed.columns) && parsed.columns.length
        ? parsed.columns
        : Object.keys(parsed.rows[0] ?? {}));
    return { columns: cols, rows: parsed.rows };
  }

  if (Array.isArray(parsed)) {
    const cols = columnsCsv
      ? columnsCsv
          .split(",")
          .map((c) => c.trim())
          .filter(Boolean)
      : Object.keys(parsed[0] ?? {});
    return { columns: cols, rows: parsed };
  }

  return null;
}

function parseJsonSafe(value: any) {
  if (typeof value === "string") {
    try {
      return JSON.parse(value);
    } catch {
      return undefined;
    }
  }
  if (value && typeof value === "object") return value;
  return undefined;
}

const timestampFormat = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'medium' });

function displayCell(value: unknown, timestamp: boolean): string {
  if (value === undefined) return '';
  if (timestamp && typeof value === 'number' && Number.isFinite(new Date(value).getTime())) {
    return timestampFormat.format(value);
  }
  return String(value);
}
